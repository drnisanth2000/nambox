// F3: backup creation, retention pruning, and weekly scratch restore verification runner.
import type { Sql } from 'postgres';
import type { Keyring } from '../secrets/keyring.js';
import { decryptBackup, encryptBackup } from './crypto.js';
import {
  collectTableRowCounts,
  diffTableRowCounts,
  type PgCommandRunner,
  type RowCountMismatch,
  type TableRowCounts,
} from './postgres.js';
import {
  type BackupTier,
  backupObjectKey,
  DEFAULT_RETENTION_POLICY,
  isWeeklyBackupDay,
  pickLatestBackup,
  planRetention,
  type RetentionPolicy,
} from './retention.js';
import type { BackupStorage } from './storage.js';

export interface RunBackupOptions {
  readonly dump: () => Promise<Buffer>;
  readonly storage: BackupStorage;
  readonly keyring: Keyring;
  readonly now?: Date;
  readonly includeWeekly?: boolean;
  readonly weeklyDayUtc?: number;
  readonly retention?: RetentionPolicy;
}

export interface RunBackupResult {
  readonly uploadedKeys: string[];
  readonly deletedKeys: string[];
  readonly keptNightly: number;
  readonly keptWeekly: number;
  readonly plaintextBytes: number;
  readonly encryptedBytes: number;
}

/** Raised when the weekly restore verification detects missing tables or row-count drift. */
export class RestoreVerificationError extends Error {
  constructor(
    readonly checkedKey: string,
    readonly mismatches: readonly RowCountMismatch[],
  ) {
    const summary = mismatches
      .map((m) => `${m.table}: expected ${m.expected ?? 'missing'}, got ${m.actual ?? 'missing'}`)
      .join('; ');
    super(`Restore verification failed for ${checkedKey}: ${summary}`);
    this.name = 'RestoreVerificationError';
  }
}

/**
 * Takes a plaintext Postgres dump, encrypts it with AES-256-GCM, uploads nightly (and weekly when
 * scheduled), and prunes expired backups to retain 14 nightly and 8 weekly copies.
 */
export async function runBackup(options: RunBackupOptions): Promise<RunBackupResult> {
  const now = options.now ?? new Date();
  const plaintext = await options.dump();
  if (plaintext.length === 0) {
    throw new Error('refusing to upload empty backup dump');
  }
  const uploadedKeys: string[] = [];

  const nightlyKey = backupObjectKey('nightly', now);
  const nightlySealed = encryptBackup(plaintext, options.keyring);
  await options.storage.put(nightlyKey, nightlySealed);
  uploadedKeys.push(nightlyKey);

  const shouldUploadWeekly =
    options.includeWeekly ?? isWeeklyBackupDay(now, options.weeklyDayUtc ?? 0);
  if (shouldUploadWeekly) {
    const weeklyKey = backupObjectKey('weekly', now);
    const weeklySealed = encryptBackup(plaintext, options.keyring);
    await options.storage.put(weeklyKey, weeklySealed);
    uploadedKeys.push(weeklyKey);
  }

  const allObjects = await options.storage.list();
  const plan = planRetention(allObjects, options.retention ?? DEFAULT_RETENTION_POLICY);
  const deletedKeys: string[] = [];
  for (const expired of plan.delete) {
    await options.storage.delete(expired.key);
    deletedKeys.push(expired.key);
  }

  return {
    uploadedKeys,
    deletedKeys,
    keptNightly: plan.keep.filter((o) => o.key.startsWith('nightly/')).length,
    keptWeekly: plan.keep.filter((o) => o.key.startsWith('weekly/')).length,
    plaintextBytes: plaintext.length,
    encryptedBytes: nightlySealed.length,
  };
}

export interface ScratchDatabaseSession {
  readonly sql: Sql;
  restore(sqlDump: Buffer): Promise<void>;
}

export interface RunRestoreCheckOptions {
  readonly storage: BackupStorage;
  readonly keyring: Keyring;
  readonly sourceSql: Sql;
  readonly openScratch: () => Promise<ScratchDatabaseSession>;
  readonly tier?: BackupTier;
  readonly schemas?: readonly string[];
}

export interface RunRestoreCheckResult {
  readonly checkedKey: string;
  readonly tableCount: number;
  readonly rowCounts: TableRowCounts;
}

/**
 * Downloads the latest encrypted backup, decrypts it, restores it into a scratch Postgres database,
 * and verifies that every table's row count matches the source database.
 */
export async function runRestoreCheck(
  options: RunRestoreCheckOptions,
): Promise<RunRestoreCheckResult> {
  const objects = await options.storage.list();
  const latest = pickLatestBackup(objects, options.tier);
  if (!latest) {
    throw new Error(
      options.tier
        ? `no encrypted ${options.tier} backup found to verify`
        : 'no encrypted backup found to verify',
    );
  }

  const sealed = await options.storage.get(latest.key);
  const decryptedSql = decryptBackup(sealed, options.keyring);
  const scratch = await options.openScratch();
  await scratch.restore(decryptedSql);

  const schemas = options.schemas ?? ['public', 'telemetry'];
  const expectedCounts = await collectTableRowCounts(options.sourceSql, schemas);
  const actualCounts = await collectTableRowCounts(scratch.sql, schemas);
  if (Object.keys(actualCounts).length === 0) {
    throw new RestoreVerificationError(latest.key, [{ table: '(none)', expected: 1, actual: 0 }]);
  }
  const mismatches = diffTableRowCounts(expectedCounts, actualCounts);
  if (mismatches.length > 0) {
    throw new RestoreVerificationError(latest.key, mismatches);
  }

  return {
    checkedKey: latest.key,
    tableCount: Object.keys(actualCounts).length,
    rowCounts: actualCounts,
  };
}

/** Helper to wire `PgCommandRunner` into `runRestoreCheck` when caller manages scratch lifecycle. */
export function scratchSessionFromRunner(
  runner: PgCommandRunner,
  scratchSql: Sql,
): ScratchDatabaseSession {
  return {
    sql: scratchSql,
    restore: (sqlDump) => runner.restore(sqlDump),
  };
}
