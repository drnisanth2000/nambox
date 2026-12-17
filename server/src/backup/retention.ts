// F3: retention planner for encrypted Postgres backups (14 nightly, 8 weekly per spec §9).
import type { BackupObject } from './storage.js';

export type BackupTier = 'nightly' | 'weekly';

export interface RetentionPolicy {
  readonly nightlyKeep: number;
  readonly weeklyKeep: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  nightlyKeep: 14,
  weeklyKeep: 8,
};

export interface RetentionPlan {
  readonly keep: BackupObject[];
  readonly delete: BackupObject[];
  readonly ignored: BackupObject[];
}

const KEY_WITH_TIMESTAMP =
  /^(nightly|weekly)\/nambox-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z\.pgdump\.enc$/;
const GENERIC_TIER_KEY = /^(nightly|weekly)\/[A-Za-z0-9._-]+\.pgdump\.enc$/;

/** Formats a deterministic object key under `nightly/` or `weekly/`. */
export function backupObjectKey(tier: BackupTier, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  return `${tier}/nambox-${stamp}.pgdump.enc`;
}

/** Extracts tier and UTC timestamp from a standard backup object key, or null if non-standard. */
export function parseBackupObjectKey(key: string): { tier: BackupTier; createdAt: Date } | null {
  const match = KEY_WITH_TIMESTAMP.exec(key);
  if (!match) return null;
  const [, tier, year, month, day, hour, minute, second, ms] = match;
  const createdAt = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      ms ? Number(ms) : 0,
    ),
  );
  if (Number.isNaN(createdAt.getTime())) return null;
  return { tier: tier as BackupTier, createdAt };
}

/** Classifies a backup object key into nightly or weekly, or null if unrelated. */
export function classifyBackupTier(key: string): BackupTier | null {
  const match = GENERIC_TIER_KEY.exec(key);
  return match ? (match[1] as BackupTier) : null;
}

/** Returns true when `at` falls on the scheduled weekly backup day (default Sunday UTC). */
export function isWeeklyBackupDay(at: Date, weeklyDayUtc = 0): boolean {
  return at.getUTCDay() === weeklyDayUtc;
}

function backupSortTime(obj: BackupObject): number {
  const t = parseBackupObjectKey(obj.key)?.createdAt.getTime() ?? obj.createdAt.getTime();
  return Number.isFinite(t) ? t : 0;
}

function compareNewestFirst(a: BackupObject, b: BackupObject): number {
  const diff = backupSortTime(b) - backupSortTime(a);
  if (diff !== 0) return diff;
  return b.key.localeCompare(a.key);
}

function assertValidCount(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative whole number`);
  }
}

/**
 * Plans retention separately for `nightly/` (default 14) and `weekly/` (default 8).
 * Unrecognized object keys are left untouched in `ignored`.
 */
export function planRetention(
  objects: readonly BackupObject[],
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): RetentionPlan {
  assertValidCount(policy.nightlyKeep, 'nightlyKeep');
  assertValidCount(policy.weeklyKeep, 'weeklyKeep');

  const nightly: BackupObject[] = [];
  const weekly: BackupObject[] = [];
  const ignored: BackupObject[] = [];

  for (const obj of objects) {
    const tier = classifyBackupTier(obj.key);
    if (tier === 'nightly') nightly.push(obj);
    else if (tier === 'weekly') weekly.push(obj);
    else ignored.push(obj);
  }

  nightly.sort(compareNewestFirst);
  weekly.sort(compareNewestFirst);

  const keep = [
    ...nightly.slice(0, policy.nightlyKeep),
    ...weekly.slice(0, policy.weeklyKeep),
  ];
  const toDelete = [
    ...nightly.slice(policy.nightlyKeep),
    ...weekly.slice(policy.weeklyKeep),
  ];

  return { keep, delete: toDelete, ignored };
}

/** Picks the newest encrypted backup overall, or within a specific tier. */
export function pickLatestBackup(
  objects: readonly BackupObject[],
  preferredTier?: BackupTier,
): BackupObject | null {
  const candidates = objects.filter((obj) => {
    const tier = classifyBackupTier(obj.key);
    if (!tier) return false;
    return preferredTier ? tier === preferredTier : true;
  });
  candidates.sort(compareNewestFirst);
  return candidates[0] ?? null;
}
