// F3 acceptance: encrypted Postgres dump, unreadable without key, wrong-key/tamper rejection,
// scratch Postgres restore with exact per-table row-count check, and 14-nightly / 8-weekly pruning.
// Synthetic test fixtures only.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../db/canonical.js';
import { runMigrations } from '../db/migrate.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createRolesAndDatabase, ROLES, type RoleName } from '../db/roles.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import {
  BackupUnreadableError,
  backupKeyringFromEnv,
  backupObjectKey,
  collectTableRowCounts,
  decryptBackup,
  diffTableRowCounts,
  encryptBackup,
  InMemoryBackupStorage,
  isWeeklyBackupDay,
  LocalDirBackupStorage,
  planRetention,
  RestoreVerificationError,
  runBackup,
  runRestoreCheck,
} from './index.js';

const TENANT_A = '0190f100-0000-7000-8000-0000000000a1';
const TENANT_B = '0190f200-0000-7000-8000-0000000000b2';
const OWNER = { id: '0190f300-0000-7000-8000-0000000000c3', kind: 'owner' as const };
const SOURCE_DB = 'nambox_backup_source';

const keyV1 = { version: 1, key: randomBytes(32) };
const keyV2 = { version: 2, key: randomBytes(32) };
const wrongKey = { version: 1, key: randomBytes(32) };
const secretKey = { version: 1, key: randomBytes(32) };

let container: StartedTestContainer;
let adminSql: Sql;
let sourceAdminSql: Sql;
let appSql: Sql;
let host: string;
let port: number;
let scratchSeq = 0;

async function execContainerOrThrow(args: string[]): Promise<string> {
  const result = await container.exec(args);
  if (result.exitCode !== 0) {
    throw new Error(`container exec failed (${args.join(' ')}): ${result.output}`);
  }
  return result.output;
}

async function dumpDatabaseFromContainer(database: string): Promise<Buffer> {
  const dumpPath = `/tmp/nambox-${Date.now()}-${Math.random().toString(16).slice(2)}.sql`;
  await execContainerOrThrow([
    'sh',
    '-c',
    `PGPASSWORD=test-admin pg_dump -U postgres -d ${database} --format=plain --no-owner --no-privileges -f ${dumpPath}`,
  ]);
  try {
    const sqlText = await execContainerOrThrow(['cat', dumpPath]);
    return Buffer.from(sqlText, 'utf8');
  } finally {
    await container.exec(['rm', '-f', dumpPath]);
  }
}

async function withScratchDatabase<T>(
  work: (session: { sql: Sql; restore: (sqlDump: Buffer) => Promise<void> }) => Promise<T>,
): Promise<T> {
  scratchSeq += 1;
  const scratchDb = `nambox_scratch_${scratchSeq}`;
  await adminSql.unsafe(`CREATE DATABASE ${scratchDb}`);
  const scratchSql = postgres(`postgres://postgres:test-admin@${host}:${port}/${scratchDb}`, {
    max: 2,
    onnotice: () => {},
  });
  try {
    return await work({
      sql: scratchSql,
      restore: async (sqlDump) => {
        const remotePath = `/tmp/${scratchDb}.sql`;
        await container.copyContentToContainer([{ content: sqlDump, target: remotePath }]);
        try {
          await execContainerOrThrow([
            'sh',
            '-c',
            `PGPASSWORD=test-admin psql -U postgres -d ${scratchDb} -v ON_ERROR_STOP=1 --quiet -f ${remotePath}`,
          ]);
        } finally {
          await container.exec(['rm', '-f', remotePath]);
        }
      },
    });
  } finally {
    await scratchSql.end();
    await adminSql.unsafe(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`);
  }
}

beforeAll(async () => {
  container = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_PASSWORD: 'test-admin' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();

  host = container.getHost();
  port = container.getMappedPort(5432);
  adminSql = postgres(`postgres://postgres:test-admin@${host}:${port}/postgres`, {
    max: 2,
    onnotice: () => {},
  });

  const passwords = Object.fromEntries(ROLES.map((r) => [r, `test-${r}`])) as Record<RoleName, string>;
  await createRolesAndDatabase(adminSql, SOURCE_DB, passwords);

  const migrateSql = postgres(`postgres://nambox_migrate:${passwords.nambox_migrate}@${host}:${port}/${SOURCE_DB}`, {
    max: 2,
    onnotice: () => {},
  });
  await runMigrations(migrateSql);
  await migrateSql.end();

  sourceAdminSql = postgres(`postgres://postgres:test-admin@${host}:${port}/${SOURCE_DB}`, {
    max: 2,
    onnotice: () => {},
  });
  appSql = postgres(`postgres://nambox_app:${passwords.nambox_app}@${host}:${port}/${SOURCE_DB}`, {
    max: 4,
    onnotice: () => {},
  });

  // Seed synthetic tenants, records, versions, audit events, secrets, and telemetry rows.
  await createTenant(sourceAdminSql, TENANT_A, 'Sample Clinic Alpha');
  await createTenant(sourceAdminSql, TENANT_B, 'Sample Clinic Beta');

  const first = await withTenant(appSql, TENANT_A, (tx) =>
    createRecord(tx, TENANT_A, {
      kind: 'mail',
      content: {
        fields: { from: 'vendor@example.test', subject: 'Synthetic Mail Subject One' },
        body: 'Synthetic vendor invoice notice for backup test.',
        attachments: [],
        trashed: false,
      },
      actor: OWNER,
      source: 'import',
      action: 'mail.import',
    }),
  );

  await withTenant(appSql, TENANT_A, async (tx) => {
    await changeRecord(tx, TENANT_A, {
      recordId: first.recordId,
      baseVersionId: first.versionId,
      content: {
        fields: { from: 'vendor@example.test', subject: 'Synthetic Mail Subject One', tag: 'Clinic' },
        body: 'Synthetic vendor invoice notice for backup test.',
        attachments: [],
        trashed: false,
      },
      actor: OWNER,
      source: 'owner_edit',
      action: 'record.tag',
    });

    await tx`
      INSERT INTO telemetry.engine_events (
        event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box,
        engine, outcome, cost_micros, shape_id, novel_shape, arm, seed_version, phi
      ) VALUES (
        ${uuidv7()}, ${TENANT_A}, ${first.recordId}, 1, now(), 'email', 'clinic',
        'rule', 'resolved', 0, ${uuidv7()}, false, 'study', 1, false
      )`;
  });

  await withTenant(appSql, TENANT_B, async (tx) => {
    await createRecord(tx, TENANT_B, {
      kind: 'mail',
      content: {
        fields: { from: 'billing@example.test', subject: 'Synthetic Mail Subject Two' },
        body: 'Synthetic tenant B record body.',
        attachments: [],
        trashed: false,
      },
      actor: OWNER,
      source: 'import',
      action: 'mail.import',
    });
  });

  const secrets = new SecretStore(appSql, new Keyring([secretKey]));
  await secrets.put(TENANT_A, 'gmail_app_password', 'synthetic-backup-test-password', OWNER);
}, 180_000);

afterAll(async () => {
  await appSql?.end();
  await sourceAdminSql?.end();
  await adminSql?.end();
  await container?.stop();
});

describe('encrypted backups and weekly restore test (F3)', () => {
  it('creates an encrypted dump that is unreadable without the key and restores exact row counts into scratch Postgres', async () => {
    const keyring = new Keyring([keyV1]);
    const storage = new InMemoryBackupStorage();
    const backupTime = new Date('2026-12-13T02:15:00.000Z'); // Sunday UTC -> weekly + nightly

    const plaintextDump = await dumpDatabaseFromContainer(SOURCE_DB);
    const plaintextStr = plaintextDump.toString('utf8');
    expect(plaintextStr).toContain('CREATE TABLE public.tenants');
    expect(plaintextStr).toContain('Sample Clinic Alpha');
    expect(plaintextStr).toContain('Synthetic Mail Subject One');

    const backupResult = await runBackup({
      dump: async () => plaintextDump,
      storage,
      keyring,
      now: backupTime,
    });

    expect(backupResult.uploadedKeys).toEqual([
      'nightly/nambox-2026-12-13T02-15-00-000Z.pgdump.enc',
      'weekly/nambox-2026-12-13T02-15-00-000Z.pgdump.enc',
    ]);
    expect(backupResult.keptNightly).toBe(1);
    expect(backupResult.keptWeekly).toBe(1);

    const rawSealed = await storage.get(backupResult.uploadedKeys[0]!);
    expect(rawSealed.subarray(0, 8).toString('ascii')).toBe('NBXBKP01');
    const rawUtf8 = rawSealed.toString('utf8');
    expect(rawUtf8).not.toContain('CREATE TABLE');
    expect(rawUtf8).not.toContain('Sample Clinic Alpha');
    expect(rawUtf8).not.toContain('Synthetic Mail Subject One');
    expect(rawUtf8).not.toContain('vendor@example.test');
    expect(rawUtf8).not.toContain(TENANT_A);
    expect(rawUtf8).not.toContain('synthetic-backup-test-password');

    await withScratchDatabase(async (scratch) => {
      const checkResult = await runRestoreCheck({
        storage,
        keyring,
        sourceSql: sourceAdminSql,
        tier: 'nightly',
        openScratch: async () => scratch,
      });

      expect(checkResult.checkedKey).toBe('nightly/nambox-2026-12-13T02-15-00-000Z.pgdump.enc');
      expect(checkResult.tableCount).toBe(27);
      expect(checkResult.rowCounts['public.tenants']).toBe(2);
      expect(checkResult.rowCounts['public.records']).toBe(2);
      expect(checkResult.rowCounts['public.record_versions']).toBe(3);
      expect(checkResult.rowCounts['public.audit_events']).toBe(4);
      expect(checkResult.rowCounts['public.secrets']).toBe(1);
      expect(checkResult.rowCounts['telemetry.engine_events']).toBe(1);

      const expectedCounts = await collectTableRowCounts(sourceAdminSql);
      expect(checkResult.rowCounts).toEqual(expectedCounts);
    });
  }, 60_000);

  it('runRestoreCheck restores directly inside openScratch and detects row-count drift', async () => {
    const keyring = new Keyring([keyV1]);
    const storage = new InMemoryBackupStorage();
    await runBackup({
      dump: () => dumpDatabaseFromContainer(SOURCE_DB),
      storage,
      keyring,
      now: new Date('2026-12-14T02:15:00.000Z'),
      includeWeekly: false,
    });

    await withScratchDatabase(async (scratch) => {
      const verified = await runRestoreCheck({
        storage,
        keyring,
        sourceSql: sourceAdminSql,
        openScratch: async () => scratch,
      });
      expect(verified.tableCount).toBe(27);

      // Mutate one row count in the scratch DB and verify mismatch detection fails cleanly.
      const tamperedCounts = { ...verified.rowCounts, 'public.records': 99 };
      const mismatches = diffTableRowCounts(verified.rowCounts, tamperedCounts);
      expect(mismatches).toEqual([{ table: 'public.records', expected: 2, actual: 99 }]);

      await scratch.sql.unsafe(`INSERT INTO public.tenants (id, name) VALUES ('${uuidv7()}', 'Extra Drift Tenant')`);
      await expect(
        runRestoreCheck({
          storage,
          keyring,
          sourceSql: sourceAdminSql,
          openScratch: async () => ({
            sql: scratch.sql,
            restore: async () => {},
          }),
        }),
      ).rejects.toBeInstanceOf(RestoreVerificationError);
    });
  }, 60_000);

  it('rejects wrong keys, missing key versions, and tampered dumps cleanly', () => {
    const sealed = encryptBackup(Buffer.from('SELECT 1;\n', 'utf8'), new Keyring([keyV1]));

    expect(() => decryptBackup(sealed, new Keyring([wrongKey]))).toThrow(BackupUnreadableError);
    expect(() => decryptBackup(sealed, new Keyring([keyV2]))).toThrow(BackupUnreadableError);
    expect(() => decryptBackup(sealed.subarray(0, 10), new Keyring([keyV1]))).toThrow(BackupUnreadableError);

    const badMagic = Buffer.from(sealed);
    badMagic[0] = 0x00;
    expect(() => decryptBackup(badMagic, new Keyring([keyV1]))).toThrow(BackupUnreadableError);

    const badVersion = Buffer.from(sealed);
    badVersion.writeUInt32BE(2, 8);
    expect(() => decryptBackup(badVersion, new Keyring([keyV1, keyV2]))).toThrow(BackupUnreadableError);

    const badNonce = Buffer.from(sealed);
    badNonce[12] = badNonce[12]! ^ 0xff;
    expect(() => decryptBackup(badNonce, new Keyring([keyV1]))).toThrow(BackupUnreadableError);

    const badTag = Buffer.from(sealed);
    badTag[24] = badTag[24]! ^ 0xff;
    expect(() => decryptBackup(badTag, new Keyring([keyV1]))).toThrow(BackupUnreadableError);

    const badCipher = Buffer.from(sealed);
    badCipher[badCipher.length - 1] = badCipher[badCipher.length - 1]! ^ 0xff;
    expect(() => decryptBackup(badCipher, new Keyring([keyV1]))).toThrow(BackupUnreadableError);

    // Rotation: backup sealed with keyV1 remains readable when keyV2 is added.
    const rotated = new Keyring([keyV1, keyV2]);
    expect(decryptBackup(sealed, rotated).toString('utf8')).toBe('SELECT 1;\n');
    const sealedV2 = encryptBackup(Buffer.from('SELECT 2;\n', 'utf8'), rotated);
    expect(decryptBackup(sealedV2, new Keyring([keyV2])).toString('utf8')).toBe('SELECT 2;\n');
  });

  it('reads NAMBOX_BACKUP_KEYS without exposing key bytes on error', () => {
    const ring = backupKeyringFromEnv({
      NAMBOX_BACKUP_KEYS: `1:${keyV1.key.toString('base64')},2:${keyV2.key.toString('base64')}`,
    });
    expect(ring.currentVersion).toBe(2);
    expect(() => backupKeyringFromEnv({})).toThrow('NAMBOX_BACKUP_KEYS is not set');

    const badKey = randomBytes(8).toString('base64');
    let caught: unknown;
    try {
      backupKeyringFromEnv({ NAMBOX_BACKUP_KEYS: `1:${badKey}` });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(badKey);
  });

  it('prunes backups to 14 nightly and 8 weekly copies while leaving unrelated keys untouched', async () => {
    const keyring = new Keyring([keyV1]);
    const storage = new InMemoryBackupStorage();

    // Seed 18 nightly backups (days 1..18) and 11 weekly backups (weeks 1..11).
    for (let day = 1; day <= 18; day += 1) {
      const ts = new Date(Date.UTC(2026, 10, day, 2, 15, 0));
      await storage.putWithTimestamp(backupObjectKey('nightly', ts), Buffer.from('n'), ts);
    }
    for (let week = 0; week < 11; week += 1) {
      const ts = new Date(Date.UTC(2026, 8, 6 + week * 7, 2, 15, 0));
      await storage.putWithTimestamp(backupObjectKey('weekly', ts), Buffer.from('w'), ts);
    }

    const latestTs = new Date(Date.UTC(2026, 10, 22, 2, 15, 0)); // Sunday -> adds 19th nightly + 12th weekly
    expect(isWeeklyBackupDay(latestTs)).toBe(true);
    expect(isWeeklyBackupDay(new Date(Date.UTC(2026, 10, 23, 2, 15, 0)))).toBe(false);

    const result = await runBackup({
      dump: async () => Buffer.from('-- synthetic dump\n', 'utf8'),
      storage,
      keyring,
      now: latestTs,
    });

    expect(result.keptNightly).toBe(14);
    expect(result.keptWeekly).toBe(8);
    expect(result.deletedKeys).toHaveLength(5 + 4);

    const remainingNightly = await storage.list('nightly/');
    const remainingWeekly = await storage.list('weekly/');
    expect(remainingNightly).toHaveLength(14);
    expect(remainingWeekly).toHaveLength(8);
    expect(remainingNightly.some((o) => o.key.includes('2026-11-01'))).toBe(false);
    expect(remainingNightly.some((o) => o.key.includes('2026-11-22'))).toBe(true);
    expect(remainingWeekly.some((o) => o.key.includes('2026-09-06'))).toBe(false);
    expect(remainingWeekly.some((o) => o.key.includes('2026-11-22'))).toBe(true);

    // Unrelated object keys in a bucket are ignored by planRetention.
    const plan = planRetention([
      ...remainingNightly,
      ...remainingWeekly,
      { key: 'notes/readme.txt', sizeBytes: 12, createdAt: new Date(0) },
    ]);
    expect(plan.ignored.map((o) => o.key)).toEqual(['notes/readme.txt']);
    expect(plan.delete).toEqual([]);
  });

  it('supports LocalDirBackupStorage round-trip and blocks path traversal keys', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'nambox-local-backup-'));
    try {
      const storage = new LocalDirBackupStorage(tempDir);
      const key = backupObjectKey('nightly', new Date('2026-12-15T02:15:00.000Z'));
      const payload = encryptBackup(Buffer.from('-- local storage test\n'), new Keyring([keyV1]));

      await storage.put(key, payload);
      const listed = await storage.list();
      expect(listed.map((o) => o.key)).toEqual([key]);
      expect((await storage.get(key)).equals(payload)).toBe(true);

      await storage.delete(key);
      expect(await storage.list()).toEqual([]);

      await expect(storage.put('../escape.pgdump.enc', payload)).rejects.toThrow(/unsafe backup object key/);
      await expect(storage.get('nightly/../secret.pgdump.enc')).rejects.toThrow(/unsafe backup object key/);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects empty dumps, live-DB restore clobbering, leading-hyphen OCI args, and invalid dates safely', async () => {
    const { LocalPgCommandRunner, pgEnvFromUrl } = await import('./postgres.js');
    const { OciCliBackupStorage } = await import('./storage.js');

    const storage = new InMemoryBackupStorage();
    await expect(
      runBackup({
        dump: async () => Buffer.alloc(0),
        storage,
        keyring: new Keyring([keyV1]),
      }),
    ).rejects.toThrow(/empty backup dump/);
    expect(await storage.list()).toEqual([]);

    const sameUrl = 'postgres://user:pass@localhost:5432/nambox?sslmode=require';
    expect(pgEnvFromUrl(sameUrl).PGSSLMODE).toBe('require');
    const runnerSame = new LocalPgCommandRunner({ sourceUrl: sameUrl, scratchUrl: sameUrl });
    await expect(runnerSame.restore(Buffer.from('SELECT 1;'))).rejects.toThrow(/live source database/);

    const runnerSys = new LocalPgCommandRunner({
      sourceUrl: sameUrl,
      scratchUrl: 'postgres://user:pass@localhost:5432/postgres',
    });
    await expect(runnerSys.restore(Buffer.from('SELECT 1;'))).rejects.toThrow(/system postgres database/);

    expect(() => new OciCliBackupStorage({ bucketName: '--auth' })).toThrow(/bucket name/);
    expect(() => new OciCliBackupStorage({ bucketName: 'nambox', namespace: '-ns' })).toThrow(/namespace/);
    expect(() => new OciCliBackupStorage({ bucketName: 'nambox', prefix: '-p' })).toThrow(/prefix/);
    const oci = new OciCliBackupStorage({ bucketName: 'nambox' });
    await expect(oci.list('--evil')).rejects.toThrow(/list prefix/);

    // Invalid Date on a generic-key backup object sorts deterministically without NaN.
    const plan = planRetention([
      { key: 'nightly/custom-a.pgdump.enc', sizeBytes: 10, createdAt: new Date('invalid') },
      { key: 'nightly/custom-b.pgdump.enc', sizeBytes: 10, createdAt: new Date('2026-12-15T00:00:00Z') },
    ], { nightlyKeep: 1, weeklyKeep: 1 });
    expect(plan.keep.map((o) => o.key)).toEqual(['nightly/custom-b.pgdump.enc']);
    expect(plan.delete.map((o) => o.key)).toEqual(['nightly/custom-a.pgdump.enc']);
  });
});
