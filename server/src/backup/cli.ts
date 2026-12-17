// F3: CLI used by deploy/backup.sh and deploy/restore-check.sh.
// All keys and database URLs come from environment variables so secrets never appear in CLI args.
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { backupKeyringFromEnv, decryptBackup, encryptBackup } from './crypto.js';
import { collectTableRowCounts, diffTableRowCounts } from './postgres.js';
import {
  type BackupTier,
  backupObjectKey,
  DEFAULT_RETENTION_POLICY,
  isWeeklyBackupDay,
  pickLatestBackup,
  planRetention,
} from './retention.js';
import {
  type BackupStorage,
  LocalDirBackupStorage,
  OciCliBackupStorage,
  R2BackupStorage,
} from './storage.js';

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`flag ${name} requires a value`);
  }
  return value;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

export function storageFromEnv(env: NodeJS.ProcessEnv = process.env): BackupStorage {
  const backend = env.NAMBOX_BACKUP_STORAGE ?? 'oci';
  if (backend === 'local') {
    const dir = env.NAMBOX_BACKUP_LOCAL_DIR;
    if (!dir) throw new Error('NAMBOX_BACKUP_LOCAL_DIR is required when NAMBOX_BACKUP_STORAGE=local');
    return new LocalDirBackupStorage(dir);
  }
  if (backend === 'oci') {
    const bucketName = env.NAMBOX_OCI_BUCKET;
    if (!bucketName) throw new Error('NAMBOX_OCI_BUCKET is required when NAMBOX_BACKUP_STORAGE=oci');
    const authRaw = env.NAMBOX_OCI_AUTH?.trim() || 'instance_principal';
    if (authRaw !== 'instance_principal' && authRaw !== 'api_key' && authRaw !== 'security_token') {
      throw new Error(`invalid NAMBOX_OCI_AUTH: ${authRaw}`);
    }
    return new OciCliBackupStorage({
      bucketName,
      ...(env.NAMBOX_OCI_NAMESPACE ? { namespace: env.NAMBOX_OCI_NAMESPACE } : {}),
      ...(env.NAMBOX_OCI_PREFIX ? { prefix: env.NAMBOX_OCI_PREFIX } : {}),
      auth: authRaw,
    });
  }
  if (backend === 'r2') {
    const accountId = env.NAMBOX_R2_ACCOUNT_ID?.trim();
    if (!accountId) throw new Error('NAMBOX_R2_ACCOUNT_ID is required when NAMBOX_BACKUP_STORAGE=r2');
    const bucketName = env.NAMBOX_R2_BUCKET?.trim();
    if (!bucketName) throw new Error('NAMBOX_R2_BUCKET is required when NAMBOX_BACKUP_STORAGE=r2');
    const accessKeyId = env.NAMBOX_R2_ACCESS_KEY_ID?.trim();
    if (!accessKeyId) {
      throw new Error('NAMBOX_R2_ACCESS_KEY_ID is required when NAMBOX_BACKUP_STORAGE=r2');
    }
    const secretAccessKey = env.NAMBOX_R2_SECRET_ACCESS_KEY?.trim();
    if (!secretAccessKey) {
      throw new Error('NAMBOX_R2_SECRET_ACCESS_KEY is required when NAMBOX_BACKUP_STORAGE=r2');
    }
    const prefix = env.NAMBOX_R2_PREFIX?.trim();
    const endpoint = env.NAMBOX_R2_ENDPOINT?.trim();
    const timeoutRaw = env.NAMBOX_R2_TIMEOUT_MS?.trim();
    let timeoutMs: number | undefined;
    if (timeoutRaw) {
      timeoutMs = Number(timeoutRaw);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
        throw new Error('NAMBOX_R2_TIMEOUT_MS must be an integer between 1 and 2147483647');
      }
    }
    return new R2BackupStorage({
      accountId,
      bucketName,
      accessKeyId,
      secretAccessKey,
      ...(prefix ? { prefix } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }
  throw new Error(`unsupported NAMBOX_BACKUP_STORAGE: ${backend}`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case 'upload-encrypted': {
      const inputPath = readFlag(args, '--input');
      if (!inputPath) throw new Error('--input is required');
      const now = new Date();
      const keyring = backupKeyringFromEnv();
      const storage = storageFromEnv();
      const plaintext = await readFile(inputPath);
      if (plaintext.length === 0) {
        throw new Error('refusing to upload empty backup dump');
      }
      const uploadedKeys: string[] = [];

      const nightlyKey = backupObjectKey('nightly', now);
      await storage.put(nightlyKey, encryptBackup(plaintext, keyring));
      uploadedKeys.push(nightlyKey);

      if (hasFlag(args, '--weekly') || isWeeklyBackupDay(now)) {
        const weeklyKey = backupObjectKey('weekly', now);
        await storage.put(weeklyKey, encryptBackup(plaintext, keyring));
        uploadedKeys.push(weeklyKey);
      }

      const [nightlyObjs, weeklyObjs] = await Promise.all([
        storage.list('nightly/'),
        storage.list('weekly/'),
      ]);
      const plan = planRetention([...nightlyObjs, ...weeklyObjs], DEFAULT_RETENTION_POLICY);
      const deletedKeys: string[] = [];
      for (const expired of plan.delete) {
        await storage.delete(expired.key);
        deletedKeys.push(expired.key);
      }

      console.log(JSON.stringify({ ok: true, uploadedKeys, deletedKeys }));
      return;
    }

    case 'download-latest': {
      const outputPath = readFlag(args, '--output');
      if (!outputPath) throw new Error('--output is required');
      const tierRaw = readFlag(args, '--tier');
      let tier: BackupTier | undefined;
      if (tierRaw !== undefined) {
        if (tierRaw !== 'nightly' && tierRaw !== 'weekly') {
          throw new Error(`invalid --tier: ${tierRaw} (expected nightly or weekly)`);
        }
        tier = tierRaw;
      }
      const keyring = backupKeyringFromEnv();
      const storage = storageFromEnv();
      const objects = tier
        ? await storage.list(`${tier}/`)
        : [...(await storage.list('nightly/')), ...(await storage.list('weekly/'))];
      const latest = pickLatestBackup(objects, tier);
      if (!latest) throw new Error('no encrypted backup found in object storage');
      const sealed = await storage.get(latest.key);
      const plaintext = decryptBackup(sealed, keyring);
      const tmpPath = `${outputPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        await writeFile(tmpPath, plaintext, { flag: 'wx', mode: 0o600 });
        await rename(tmpPath, outputPath);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      console.log(JSON.stringify({ ok: true, key: latest.key, bytes: plaintext.length }));
      return;
    }

    case 'verify-counts': {
      const sourceUrl = process.env.SOURCE_DATABASE_URL;
      const scratchUrl = process.env.SCRATCH_DATABASE_URL;
      if (!sourceUrl || !scratchUrl) {
        throw new Error('SOURCE_DATABASE_URL and SCRATCH_DATABASE_URL must be set');
      }
      const sourceSql = postgres(sourceUrl, { max: 1, onnotice: () => {} });
      const scratchSql = postgres(scratchUrl, { max: 1, onnotice: () => {} });
      try {
        const expected = await collectTableRowCounts(sourceSql);
        const actual = await collectTableRowCounts(scratchSql);
        if (Object.keys(actual).length === 0) {
          throw new Error('scratch database contains 0 tables (failing closed)');
        }
        const mismatches = diffTableRowCounts(expected, actual);
        if (mismatches.length > 0) {
          console.error(JSON.stringify({ ok: false, mismatches }));
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify({
          ok: true,
          tableCount: Object.keys(actual).length,
          rowCounts: actual,
        }));
      } finally {
        await Promise.all([sourceSql.end(), scratchSql.end()]);
      }
      return;
    }

    default:
      throw new Error(
        'usage: backup-cli <upload-encrypted --input FILE [--weekly] | download-latest --output FILE [--tier nightly|weekly] | verify-counts>',
      );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
