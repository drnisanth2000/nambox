// D2: Mac helper pairing, device token lifecycle, and single-claim approved job channel.
// The server never initiates a connection to the Mac; the helper connects out, claims
// approved jobs atomically (FOR UPDATE SKIP LOCKED), and posts back receipts.
import { createHash, randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { ActionType, Device } from '../../../web/src/api/contract.js';
import { isForbiddenFolder, isMailCleanup, isMailRunnerAction } from '../../../web/src/api/core/actions.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { appendAuditEvent } from '../db/audit.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';

export const HELPER_ACTION_TYPES = new Set(['pdf.file', 'file.cleanup', 'agent.handoff'] as const);
export type HelperActionType = 'pdf.file' | 'file.cleanup' | 'agent.handoff';

const DEFAULT_PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_JOB_LEASE_MS = 2 * 60 * 1000; // 2 minutes
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEVICE_NAME_LEN = 120;
const MAX_ERROR_MESSAGE_LEN = 500;

export interface DevicePairingServiceOptions {
  /** Postgres pool connected as nambox_app. */
  sql: Sql;
  tenantId: string;
  pairingCodeTtlMs?: number;
  jobLeaseMs?: number;
  now?: () => Date;
}

export interface PairingCodeResult {
  id: string;
  code: string;
  device_name: string;
  expires_at: string;
}

export interface PairExchangeResult {
  device: Device;
  device_token: string;
}

export interface HelperJob {
  id: string;
  action_proposal_id: string;
  action_type: HelperActionType;
  params: Record<string, unknown>;
  state: 'queued' | 'claimed' | 'succeeded' | 'failed';
  target_device_id: string | null;
  claim_id: string | null;
  claimed_by_device_id: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  completed_at: string | null;
  receipt: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
}

export class DeviceAuthError extends Error {
  readonly status: 400 | 401 | 404 | 409;
  readonly code:
    | 'unauthenticated'
    | 'invalid_pairing_code'
    | 'invalid_params'
    | 'not_found'
    | 'job_not_claimed'
    | 'not_approved'
    | 'kill_switch';

  constructor(
    status: 400 | 401 | 404 | 409,
    code:
      | 'unauthenticated'
      | 'invalid_pairing_code'
      | 'invalid_params'
      | 'not_found'
      | 'job_not_claimed'
      | 'not_approved'
      | 'kill_switch',
    message: string,
  ) {
    super(message);
    this.name = 'DeviceAuthError';
    this.status = status;
    this.code = code;
  }
}

interface HelperDeviceRow {
  id: string;
  name: string;
  paired_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
}

interface HelperJobRow {
  id: string;
  action_proposal_id: string;
  action_type: HelperActionType;
  params: Record<string, unknown>;
  state: 'queued' | 'claimed' | 'succeeded' | 'failed';
  target_device_id: string | null;
  claim_id: string | null;
  claimed_by_device_id: string | null;
  claimed_at: Date | null;
  lease_expires_at: Date | null;
  completed_at: Date | null;
  receipt: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  value?: Device;
  error?: StoredError;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function cleanDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Mac helper';
  const trimmed = raw.trim().replace(/[\r\n\t]+/g, ' ');
  if (!trimmed) return 'Mac helper';
  return trimmed.slice(0, MAX_DEVICE_NAME_LEN);
}

function toDevice(row: HelperDeviceRow): Device {
  return {
    id: row.id,
    name: row.name,
    paired_at: row.paired_at.toISOString(),
    last_seen_at: row.last_seen_at ? row.last_seen_at.toISOString() : null,
    revoked_at: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

function toJob(row: HelperJobRow): HelperJob {
  return {
    id: row.id,
    action_proposal_id: row.action_proposal_id,
    action_type: row.action_type,
    params: row.params,
    state: row.state,
    target_device_id: row.target_device_id,
    claim_id: row.claim_id,
    claimed_by_device_id: row.claimed_by_device_id,
    claimed_at: row.claimed_at ? row.claimed_at.toISOString() : null,
    lease_expires_at: row.lease_expires_at ? row.lease_expires_at.toISOString() : null,
    completed_at: row.completed_at ? row.completed_at.toISOString() : null,
    receipt: row.receipt,
    error_message: row.error_message,
    created_at: row.created_at.toISOString(),
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function readBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

export class DevicePairingService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly pairingCodeTtlMs: number;
  private readonly jobLeaseMs: number;
  private readonly now: () => Date;

  constructor(opts: DevicePairingServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.pairingCodeTtlMs = opts.pairingCodeTtlMs ?? DEFAULT_PAIRING_CODE_TTL_MS;
    this.jobLeaseMs = opts.jobLeaseMs ?? DEFAULT_JOB_LEASE_MS;
    if (!Number.isFinite(this.pairingCodeTtlMs) || this.pairingCodeTtlMs <= 0) {
      throw new RangeError('pairingCodeTtlMs must be a finite positive number');
    }
    if (!Number.isFinite(this.jobLeaseMs) || this.jobLeaseMs <= 0) {
      throw new RangeError('jobLeaseMs must be a finite positive number');
    }
    this.now = opts.now ?? (() => new Date());
  }

  /** Owner generates a short-lived, single-use pairing code to paste into the Mac helper. */
  async createPairingCode(opts: { deviceName?: string } = {}): Promise<PairingCodeResult> {
    const id = uuidv7();
    const deviceName = cleanDeviceName(opts.deviceName);
    const code = randomBytes(18).toString('base64url');
    const codeHash = sha256Hex(code);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.pairingCodeTtlMs);

    await withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`
        INSERT INTO helper_pairing_codes (id, tenant_id, code_hash, device_name, expires_at, created_at)
        VALUES (${id}, ${this.tenantId}, ${codeHash}, ${deviceName}, ${expiresAt}, ${now})
      `;
      await appendAuditEvent(tx, this.tenantId, {
        actorId: this.tenantId,
        actorKind: 'owner',
        action: 'device.pair_code_created',
        outcome: 'committed',
        detail: { contract: true, pairing_code_id: id, device_name: deviceName, expires_at: expiresAt.toISOString() },
      });
    });

    return { id, code, device_name: deviceName, expires_at: expiresAt.toISOString() };
  }

  /** Helper exchanges a valid, unused pairing code for a long-lived opaque device token. */
  async exchangePairingCode(input: { code: string; deviceName?: string }): Promise<PairExchangeResult> {
    if (typeof input.code !== 'string' || input.code.trim().length < 8) {
      throw new DeviceAuthError(401, 'invalid_pairing_code', 'The pairing code is invalid or expired');
    }
    const codeHash = sha256Hex(input.code.trim());

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const now = this.now();
      const [consumed] = await tx<{ id: string; device_name: string }[]>`
        UPDATE helper_pairing_codes
           SET used_at = ${now}
         WHERE code_hash = ${codeHash}
           AND used_at IS NULL
           AND expires_at > ${now}
        RETURNING id, device_name
      `;
      if (!consumed) {
        throw new DeviceAuthError(401, 'invalid_pairing_code', 'The pairing code is invalid or expired');
      }

      const deviceId = uuidv7();
      const deviceToken = randomBytes(32).toString('base64url');
      const tokenHash = sha256Hex(deviceToken);
      const name = input.deviceName !== undefined ? cleanDeviceName(input.deviceName) : consumed.device_name;

      const [deviceRow] = await tx<HelperDeviceRow[]>`
        INSERT INTO helper_devices (id, tenant_id, name, token_hash, paired_at, last_seen_at)
        VALUES (${deviceId}, ${this.tenantId}, ${name}, ${tokenHash}, ${now}, ${now})
        RETURNING id, name, paired_at, last_seen_at, revoked_at
      `;

      await appendAuditEvent(tx, this.tenantId, {
        actorId: deviceId,
        actorKind: 'system',
        action: 'device.paired',
        outcome: 'committed',
        detail: { contract: true, device_id: deviceId, device_name: name, pairing_code_id: consumed.id },
      });

      return { device: toDevice(deviceRow!), device_token: deviceToken };
    });
  }

  /** Verifies a helper's Bearer token. Returns null for missing, unknown, or revoked tokens. */
  async authenticateHelper(bearerToken: string | null): Promise<Device | null> {
    if (!bearerToken || bearerToken.length < 16) return null;
    const tokenHash = sha256Hex(bearerToken);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const now = this.now();
      const [row] = await tx<HelperDeviceRow[]>`
        UPDATE helper_devices
           SET last_seen_at = ${now}
         WHERE token_hash = ${tokenHash}
           AND revoked_at IS NULL
        RETURNING id, name, paired_at, last_seen_at, revoked_at
      `;
      return row ? toDevice(row) : null;
    });
  }

  /** Lists all paired Mac helpers for this tenant. */
  async listDevices(): Promise<Device[]> {
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<HelperDeviceRow[]>`
        SELECT id, name, paired_at, last_seen_at, revoked_at
          FROM helper_devices
         ORDER BY paired_at ASC, id ASC
      `;
      return rows.map(toDevice);
    });
  }

  /** Returns true if the given device id belongs to a paired helper (even if already revoked). */
  async hasDevice(id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        SELECT id FROM helper_devices WHERE id = ${id}
      `;
      return row !== undefined;
    });
  }

  /** Immediately revokes a paired helper so its device token stops working on the next request. */
  async revokeDevice(id: string, idempotencyKey: string): Promise<Device> {
    checkIdempotencyKey(idempotencyKey);
    const method = `revokeHelperDevice:${id}`;

    const outcome = await withTenant(this.sql, this.tenantId, async (tx): Promise<
      | { ok: true; value: Device }
      | { ok: false; error: ApiError }
    > => {
      const now = this.now();
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.tenantId}:${idempotencyKey}`}, 0))`;

      const [existingKey] = await tx<{ response: IdempotencyEnvelope }[]>`
        SELECT response FROM idempotency_keys WHERE key = ${idempotencyKey}
      `;
      if (existingKey) {
        const env = existingKey.response;
        if (env.method !== method) throw keyReused();
        if (env.error) {
          return {
            ok: false,
            error: new ApiError(env.error.status, env.error.code, env.error.message, env.error.extra),
          };
        }
        return { ok: true, value: env.value! };
      }

      if (!UUID.test(id)) {
        const err = new ApiError(404, 'not_found', 'Device not found');
        await this.storeIdempotentError(tx, idempotencyKey, method, err, now);
        return { ok: false, error: err };
      }

      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR UPDATE`;

      const [row] = await tx<HelperDeviceRow[]>`
        SELECT id, name, paired_at, last_seen_at, revoked_at
          FROM helper_devices
         WHERE id = ${id}
         FOR UPDATE
      `;
      if (!row) {
        const err = new ApiError(404, 'not_found', 'Device not found');
        await this.storeIdempotentError(tx, idempotencyKey, method, err, now);
        return { ok: false, error: err };
      }
      if (row.revoked_at !== null) {
        const err = new ApiError(409, 'already_revoked', 'This device is already revoked');
        await this.storeIdempotentError(tx, idempotencyKey, method, err, now);
        return { ok: false, error: err };
      }

      const [updated] = await tx<HelperDeviceRow[]>`
        UPDATE helper_devices
           SET revoked_at = ${now}
         WHERE id = ${id}
        RETURNING id, name, paired_at, last_seen_at, revoked_at
      `;
      const device = toDevice(updated!);

      await appendAuditEvent(tx, this.tenantId, {
        actorId: this.tenantId,
        actorKind: 'owner',
        action: 'device.revoked',
        outcome: 'committed',
        detail: { contract: true, device_id: id, device_name: device.name },
      });

      // Fail any outstanding queued/claimed jobs bound specifically to this revoked device,
      // settle their parent action proposals as failed, and cascade to waiting dependents.
      const orphanedJobs = await tx<{
        id: string;
        action_proposal_id: string;
        action_type: string;
        params: Record<string, unknown>;
      }[]>`
        UPDATE helper_jobs
           SET state = 'failed',
               completed_at = ${now},
               error_message = 'Target helper device was revoked'
         WHERE target_device_id = ${id}
           AND state IN ('queued', 'claimed')
        RETURNING id, action_proposal_id, action_type, params
      `;
      for (const job of orphanedJobs) {
        if (job.action_type === 'pdf.file' && job.params?.target === 'both') {
          const [prevRow] = await tx<{ receipt: Record<string, unknown> | null }[]>`
            SELECT receipt
              FROM audit_events
             WHERE detail ->> 'action_proposal_id' = ${job.action_proposal_id}
               AND action = ANY(${['pdf.filed_gdrive', 'pdf.filed_mac', 'pdf.filed_both', 'pdf.mac_queued', 'pdf.mac_done', 'pdf.mac_failed', 'pdf.filing_failed']}::text[])
               AND receipt IS NOT NULL
             ORDER BY seq DESC
             LIMIT 1
          `;
          const prevDest = (prevRow?.receipt?.destinations && typeof prevRow.receipt.destinations === 'object')
            ? prevRow.receipt.destinations as Record<string, unknown>
            : {};
          const gdriveState = prevDest.gdrive === 'done' || prevDest.gdrive === 'failed' ? prevDest.gdrive : 'pending';
          const prevSha = typeof prevRow?.receipt?.sha256 === 'string' ? prevRow.receipt.sha256 : undefined;
          const prevSize = typeof prevRow?.receipt?.size_bytes === 'number' ? prevRow.receipt.size_bytes : undefined;
          await appendAuditEvent(tx, this.tenantId, {
            actorId: this.tenantId,
            actorKind: 'system',
            action: 'pdf.mac_failed',
            outcome: 'failed',
            reason: 'target_device_revoked',
            detail: {
              contract: true,
              actor: 'system',
              job_id: job.id,
              action_proposal_id: job.action_proposal_id,
              device_id: id,
              action_type: job.action_type,
              target: 'both',
            },
            receipt: {
              target: 'both',
              destinations: { gdrive: gdriveState, mac: 'failed' },
              has_gdrive_file_id: prevRow?.receipt?.has_gdrive_file_id === true,
              ...(prevSha ? { sha256: prevSha } : {}),
              ...(prevSize !== undefined ? { size_bytes: prevSize } : {}),
              error_code: 'mac_dispatch_failed',
            },
          });
          continue;
        }
        const failReceipt = {
          provider: 'server',
          at: now.toISOString(),
          job_id: job.id,
          response: 'the target helper device was revoked',
        };
        await tx`
          UPDATE action_proposals
             SET outcome = 'failed',
                 receipt = ${JSON.stringify(failReceipt)}::text::jsonb
           WHERE id = ${job.action_proposal_id}
             AND outcome IS NULL
        `;
        await appendAuditEvent(tx, this.tenantId, {
          actorId: this.tenantId,
          actorKind: 'system',
          action: 'helper.job_failed',
          outcome: 'failed',
          reason: 'target helper device was revoked',
          detail: {
            contract: true,
            job_id: job.id,
            action_proposal_id: job.action_proposal_id,
            device_id: id,
            action_type: job.action_type,
            ok: false,
          },
        });
        await this.failWaitingDependents(tx, this.tenantId, job.action_proposal_id, now);
      }

      const envelope: IdempotencyEnvelope = { method, value: device };
      await tx`
        INSERT INTO idempotency_keys (tenant_id, key, ok, response, created_at)
        VALUES (${this.tenantId}, ${idempotencyKey}, true, ${tx.json(envelope as never)}, ${now})
      `;
      return { ok: true, value: device };
    });

    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  /**
   * Queues an approved Mac action proposal as a helper job.
   * Refuses any action proposal that has not been approved by the owner (§11.3, §11.8).
   */
  async enqueueApprovedJob(actionProposalId: string): Promise<HelperJob> {
    if (!UUID.test(actionProposalId)) {
      throw new ApiError(404, 'not_found', 'Action proposal not found');
    }
    const now = this.now();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // Lock audit_heads BEFORE action_proposals to match ServerApi's lock order and prevent 40P01 deadlocks.
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR UPDATE`;

      const [proposal] = await tx<{
        id: string;
        action_type: string;
        params: Record<string, unknown>;
        state: string;
        outcome: string | null;
      }[]>`
        SELECT id, action_type, params, state, outcome
          FROM action_proposals
         WHERE id = ${actionProposalId}
         FOR UPDATE
      `;
      if (!proposal) {
        throw new ApiError(404, 'not_found', 'Action proposal not found');
      }
      if (proposal.state !== 'approved') {
        throw new DeviceAuthError(
          409,
          'not_approved',
          'Only approved action proposals can be queued for the Mac helper',
        );
      }
      if (!HELPER_ACTION_TYPES.has(proposal.action_type as HelperActionType)) {
        throw new ApiError(
          422,
          'invalid_params',
          'This action type is not executed by the Mac helper',
        );
      }
      if (proposal.action_type === 'pdf.file' && proposal.params?.target === 'gdrive') {
        throw new ApiError(
          422,
          'invalid_params',
          'Google Drive-only pdf.file actions are not executed by the Mac helper',
        );
      }

      const [existing] = await tx<HelperJobRow[]>`
        SELECT id, action_proposal_id, action_type, params, state,
               target_device_id, claim_id,
               claimed_by_device_id, claimed_at, lease_expires_at,
               completed_at, receipt, error_message, created_at
          FROM helper_jobs
         WHERE action_proposal_id = ${actionProposalId}
      `;
      if (existing) {
        // Allow retry for target='both' pdf.file when the previous Mac attempt failed and proposal is still open.
        if (
          existing.state === 'failed'
          && proposal.action_type === 'pdf.file'
          && proposal.params?.target === 'both'
          && proposal.outcome === null
        ) {
          const [requeued] = await tx<HelperJobRow[]>`
            UPDATE helper_jobs
               SET state = 'queued',
                   claimed_by_device_id = NULL,
                   claim_id = NULL,
                   claimed_at = NULL,
                   lease_expires_at = NULL,
                   completed_at = NULL,
                   receipt = NULL,
                   error_message = NULL,
                   created_at = ${now}
             WHERE id = ${existing.id}
            RETURNING id, action_proposal_id, action_type, params, state,
                      target_device_id, claim_id,
                      claimed_by_device_id, claimed_at, lease_expires_at,
                      completed_at, receipt, error_message, created_at
          `;
          await appendAuditEvent(tx, this.tenantId, {
            actorId: this.tenantId,
            actorKind: 'system',
            action: 'helper.job_queued',
            outcome: 'committed',
            detail: {
              contract: true,
              job_id: existing.id,
              action_proposal_id: actionProposalId,
              action_type: proposal.action_type,
              retry: true,
            },
          });
          return toJob(requeued!);
        }
        return toJob(existing);
      }

      let targetDeviceId: string | null = null;
      if (proposal.params.device_id !== undefined) {
        const rawTarget = typeof proposal.params.device_id === 'string' ? proposal.params.device_id.trim() : '';
        if (!UUID.test(rawTarget)) {
          throw new DeviceAuthError(400, 'invalid_params', 'The target helper device is not valid');
        }
        const [dev] = await tx<{ id: string }[]>`
          SELECT id FROM helper_devices WHERE id = ${rawTarget} AND revoked_at IS NULL
        `;
        if (!dev) {
          throw new DeviceAuthError(409, 'invalid_params', 'The target helper device is not paired');
        }
        targetDeviceId = dev.id;
      }

      const jobId = uuidv7();
      const [inserted] = await tx<HelperJobRow[]>`
        INSERT INTO helper_jobs (
          id, tenant_id, action_proposal_id, action_type, params, state, target_device_id, created_at
        )
        VALUES (
          ${jobId},
          ${this.tenantId},
          ${actionProposalId},
          ${proposal.action_type},
          ${tx.json(proposal.params as never)},
          'queued',
          ${targetDeviceId},
          ${now}
        )
        RETURNING id, action_proposal_id, action_type, params, state,
                  target_device_id, claim_id,
                  claimed_by_device_id, claimed_at, lease_expires_at,
                  completed_at, receipt, error_message, created_at
      `;

      await appendAuditEvent(tx, this.tenantId, {
        actorId: this.tenantId,
        actorKind: 'system',
        action: 'helper.job_queued',
        outcome: 'committed',
        detail: { contract: true,
          job_id: jobId,
          action_proposal_id: actionProposalId,
          action_type: proposal.action_type,
        },
      });

      return toJob(inserted!);
    });
  }

  /**
   * Atomically claims the oldest queued (or lease-expired) job for the authenticated helper.
   * Uses FOR UPDATE SKIP LOCKED so concurrent helpers never receive the same job.
   * Serializes with kill-switch writes (audit_heads FOR SHARE) and device revocation (helper_devices FOR SHARE),
   * respects target_device_id routing, and issues a fresh per-lease claim_id on every claim.
   */
  async claimNextJob(
    deviceId: string,
    actionTypes?: readonly HelperActionType[],
    opts?: { supportsPasswordPdf?: boolean },
  ): Promise<HelperJob | null> {
    if (!UUID.test(deviceId)) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired');
    }
    let allowedTypes: HelperActionType[] | null = null;
    if (actionTypes !== undefined) {
      allowedTypes = [];
      for (const t of actionTypes) {
        if (!HELPER_ACTION_TYPES.has(t)) {
          throw new DeviceAuthError(400, 'invalid_params', `Unsupported helper action type: ${String(t)}`);
        }
        allowedTypes.push(t);
      }
      if (allowedTypes.length === 0) return null;
    }
    const skipPasswordPdf = opts?.supportsPasswordPdf === false;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // Lock audit_heads FOR SHARE to serialize with ServerApi.setKillSwitch (which locks audit_heads FOR UPDATE),
      // including the very first toggle when no kill_switches row exists yet.
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR SHARE`;

      // Lock the device row FOR SHARE to serialize with revokeDevice (which locks helper_devices FOR UPDATE).
      const [device] = await tx<{ id: string }[]>`
        SELECT id FROM helper_devices WHERE id = ${deviceId} AND revoked_at IS NULL FOR SHARE
      `;
      if (!device) {
        throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is no longer paired');
      }

      const [ks] = await tx<{ is_on: boolean }[]>`
        SELECT is_on FROM kill_switches WHERE tenant_id = ${this.tenantId}
      `;
      if (ks?.is_on === true) {
        return null;
      }

      const reclaimNow = this.now();
      const [candidate] = allowedTypes !== null
        ? await tx<{ id: string }[]>`
            SELECT id
              FROM helper_jobs
             WHERE (state = 'queued' OR (state = 'claimed' AND lease_expires_at <= ${reclaimNow}))
               AND (target_device_id IS NULL OR target_device_id = ${deviceId})
               AND action_type = ANY(${allowedTypes}::text[])
               AND (
                 NOT ${skipPasswordPdf}
                 OR action_type <> 'pdf.file'
                 OR coalesce((params ->> 'password_protected')::boolean, false) = false
               )
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1
          `
        : await tx<{ id: string }[]>`
            SELECT id
              FROM helper_jobs
             WHERE (state = 'queued' OR (state = 'claimed' AND lease_expires_at <= ${reclaimNow}))
               AND (target_device_id IS NULL OR target_device_id = ${deviceId})
               AND (
                 NOT ${skipPasswordPdf}
                 OR action_type <> 'pdf.file'
                 OR coalesce((params ->> 'password_protected')::boolean, false) = false
               )
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1
          `;
      if (!candidate) return null;

      const claimNow = this.now();
      const leaseExpiresAt = new Date(claimNow.getTime() + this.jobLeaseMs);
      const claimId = uuidv7();

      const [claimed] = await tx<HelperJobRow[]>`
        UPDATE helper_jobs
           SET state = 'claimed',
               claim_id = ${claimId},
               claimed_by_device_id = ${deviceId},
               claimed_at = ${claimNow},
               lease_expires_at = ${leaseExpiresAt}
         WHERE id = ${candidate.id}
        RETURNING id, action_proposal_id, action_type, params, state,
                  target_device_id, claim_id,
                  claimed_by_device_id, claimed_at, lease_expires_at,
                  completed_at, receipt, error_message, created_at
      `;

      await appendAuditEvent(tx, this.tenantId, {
        actorId: deviceId,
        actorKind: 'system',
        action: 'helper.job_claimed',
        outcome: 'committed',
        detail: {
          contract: true,
          job_id: candidate.id,
          claim_id: claimId,
          action_proposal_id: claimed!.action_proposal_id,
          device_id: deviceId,
          action_type: claimed!.action_type,
        },
      });

      return toJob(claimed!);
    });
  }

  /**
   * Verifies that `deviceId` currently holds an active lease (`claim_id` match, unexpired)
   * on a `pdf.file` helper job so the server can safely stream its approved attachment bytes.
   */
  async getClaimedJobForAttachment(
    deviceId: string,
    jobId: string,
    claimId: string,
  ): Promise<HelperJob> {
    if (!UUID.test(deviceId)) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired');
    }
    if (!UUID.test(jobId)) {
      throw new DeviceAuthError(404, 'not_found', 'Job not found');
    }
    if (!UUID.test(claimId)) {
      throw new DeviceAuthError(400, 'invalid_params', 'X-NamBox-Claim-Id must be a valid UUID');
    }

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR SHARE`;

      const [device] = await tx<{ id: string }[]>`
        SELECT id FROM helper_devices WHERE id = ${deviceId} AND revoked_at IS NULL FOR SHARE
      `;
      if (!device) {
        throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is no longer paired');
      }

      const [ks] = await tx<{ is_on: boolean }[]>`
        SELECT is_on FROM kill_switches WHERE tenant_id = ${this.tenantId}
      `;
      if (ks?.is_on === true) {
        throw new DeviceAuthError(409, 'kill_switch', 'The kill switch is on');
      }

      const now = this.now();
      const [claimed] = await tx<HelperJobRow[]>`
        SELECT id, action_proposal_id, action_type, params, state,
               target_device_id, claim_id,
               claimed_by_device_id, claimed_at, lease_expires_at,
               completed_at, receipt, error_message, created_at
          FROM helper_jobs
         WHERE id = ${jobId}
           AND action_type = 'pdf.file'
           AND claimed_by_device_id = ${deviceId}
           AND state = 'claimed'
           AND lease_expires_at > ${now}
           AND claim_id = ${claimId}::uuid
      `;
      if (!claimed) {
        throw new DeviceAuthError(
          409,
          'job_not_claimed',
          'This PDF filing job is not currently claimed by this helper',
        );
      }
      return toJob(claimed);
    });
  }

  /** Records the local execution result (receipt or error) from the helper that claimed the job. */
  async reportJobResult(
    deviceId: string,
    jobId: string,
    result: { ok: boolean; claim_id?: string; receipt?: Record<string, unknown>; error?: string },
  ): Promise<HelperJob> {
    if (!UUID.test(deviceId)) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired');
    }
    if (!UUID.test(jobId)) {
      throw new DeviceAuthError(404, 'not_found', 'Job not found');
    }
    if (typeof result.ok !== 'boolean') {
      throw new DeviceAuthError(400, 'invalid_params', 'Job result must include ok: true or false');
    }
    if (result.claim_id !== undefined && (typeof result.claim_id !== 'string' || !UUID.test(result.claim_id))) {
      throw new DeviceAuthError(400, 'invalid_params', 'claim_id must be a valid UUID');
    }
    if (result.receipt !== undefined && !isPlainObject(result.receipt)) {
      throw new DeviceAuthError(400, 'invalid_params', 'Job receipt must be a JSON object');
    }
    if (result.receipt !== undefined && Buffer.byteLength(JSON.stringify(result.receipt), 'utf8') > 16_384) {
      throw new DeviceAuthError(400, 'invalid_params', 'Job receipt exceeds the 16 KiB limit');
    }
    const receipt = result.receipt ?? null;
    const expectedClaimId = result.claim_id ?? null;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // Lock the tenant audit head FIRST so lock ordering matches ServerApi.approveAction
      // and DevicePairingService.revokeDevice (prevents 40P01 deadlocks on concurrent settlement).
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR UPDATE`;

      const [device] = await tx<{ id: string }[]>`
        SELECT id FROM helper_devices WHERE id = ${deviceId} AND revoked_at IS NULL FOR SHARE
      `;
      if (!device) {
        throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is no longer paired');
      }

      const now = this.now();
      const [claimed] = await tx<HelperJobRow[]>`
        SELECT id, action_proposal_id, action_type, params, state,
               target_device_id, claim_id,
               claimed_by_device_id, claimed_at, lease_expires_at,
               completed_at, receipt, error_message, created_at
          FROM helper_jobs
         WHERE id = ${jobId}
           AND claimed_by_device_id = ${deviceId}
           AND state = 'claimed'
           AND lease_expires_at > ${now}
           AND (claim_id IS NULL OR claim_id = ${expectedClaimId}::uuid)
         FOR UPDATE
      `;
      if (!claimed) {
        // Idempotent retry: if this same device already settled this exact claim_id
        // (e.g., network drop or post-settlement follow-up proposal failure triggered a retry),
        // return the settled job so follow-up recovery (like password-PDF mismatch re-proposal) can complete.
        if (expectedClaimId !== null) {
          const [settled] = await tx<HelperJobRow[]>`
            SELECT id, action_proposal_id, action_type, params, state,
                   target_device_id, claim_id,
                   claimed_by_device_id, claimed_at, lease_expires_at,
                   completed_at, receipt, error_message, created_at
              FROM helper_jobs
             WHERE id = ${jobId}
               AND claimed_by_device_id = ${deviceId}
               AND claim_id = ${expectedClaimId}::uuid
               AND state IN ('succeeded', 'failed')
          `;
          if (settled) {
            return toJob(settled);
          }
        }
        throw new DeviceAuthError(
          409,
          'job_not_claimed',
          'This job is not currently claimed by this helper',
        );
      }

      // For pdf.file, a claimed success MUST carry a verified save receipt (saved === true,
      // safe path under the approved folder, and matching 64-hex SHA-256) so an unverified
      // report can never commit the filing action or release a dependent mail.delete_forever.
      const SHA256_HEX = /^[0-9a-f]{64}$/i;
      let effectiveOk = result.ok;
      let effectiveError = result.ok
        ? null
        : (typeof result.error === 'string' && result.error.trim().length > 0
          ? result.error.trim().slice(0, MAX_ERROR_MESSAGE_LEN)
          : 'The Mac helper could not finish this job');

      if (effectiveOk && claimed.action_type === 'pdf.file') {
        const approvedFolder = typeof claimed.params.folder === 'string' ? claimed.params.folder : '';
        const approvedHash = typeof claimed.params.attachment_hash === 'string'
          ? claimed.params.attachment_hash.trim()
          : '';
        const passwordProtected = claimed.params.password_protected === true;
        const isBothTarget = claimed.params.target === 'both';
        const rec = receipt ?? {};
        const recPath = typeof rec.path === 'string' ? rec.path.replaceAll('\\', '/').replace(/^\/+/, '') : '';
        const normFolder = approvedFolder.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
        const recSegs = recPath.split('/');
        const folderSegs = normFolder.split('/');
        const baseName = recSegs[recSegs.length - 1] ?? '';
        const exactDepthPdf = !isBothTarget || (
          recSegs.length === folderSegs.length + 1
          && !baseName.startsWith('.')
          && baseName.toLowerCase().endsWith('.pdf')
          && baseName.length > 4
        );
        const safePath = normFolder.length > 0
          && !isForbiddenFolder(normFolder)
          && !isForbiddenFolder(recPath)
          && recPath.startsWith(`${normFolder}/`)
          && !recSegs.some((seg) => seg === '' || seg === '.' || seg === '..')
          && exactDepthPdf;
        const recHash = typeof rec.sha256 === 'string' ? rec.sha256 : '';
        const unlockedOk = !isBothTarget || !passwordProtected || rec.unlocked === true;
        const validHash = passwordProtected
          ? (unlockedOk && SHA256_HEX.test(recHash))
          : (SHA256_HEX.test(recHash) && SHA256_HEX.test(approvedHash) && recHash.toLowerCase() === approvedHash.toLowerCase());
        if (rec.saved !== true || !safePath || !validHash) {
          effectiveOk = false;
          effectiveError = 'PDF filing receipt did not establish a verified save';
        }
      }

      const nextState = effectiveOk ? 'succeeded' : 'failed';
      const [updated] = await tx<HelperJobRow[]>`
        UPDATE helper_jobs
           SET state = ${nextState},
               completed_at = ${now},
               receipt = ${receipt !== null ? tx.json(receipt as never) : null},
               error_message = ${effectiveError}
         WHERE id = ${jobId}
        RETURNING id, action_proposal_id, action_type, params, state,
                  target_device_id, claim_id,
                  claimed_by_device_id, claimed_at, lease_expires_at,
                  completed_at, receipt, error_message, created_at
      `;

      const isBothPdf = updated!.action_type === 'pdf.file' && updated!.params?.target === 'both';
      let finalizedBoth = false;
      if (isBothPdf) {
        const [prevRow] = await tx<{ receipt: Record<string, unknown> | null }[]>`
          SELECT receipt
            FROM audit_events
           WHERE detail ->> 'action_proposal_id' = ${updated!.action_proposal_id}
             AND action = ANY(${['pdf.filed_gdrive', 'pdf.filed_mac', 'pdf.filed_both', 'pdf.mac_queued', 'pdf.mac_done', 'pdf.mac_failed', 'pdf.filing_failed']}::text[])
             AND receipt IS NOT NULL
           ORDER BY seq DESC
           LIMIT 1
        `;
        const prevReceipt = prevRow?.receipt ?? {};
        const prevDest = (prevReceipt.destinations && typeof prevReceipt.destinations === 'object')
          ? prevReceipt.destinations as Record<string, unknown>
          : {};
        const gdriveState = prevDest.gdrive === 'done' || prevDest.gdrive === 'failed'
          ? prevDest.gdrive
          : 'pending';
        const prevSha256 = typeof prevReceipt.sha256 === 'string' && SHA256_HEX.test(prevReceipt.sha256)
          ? prevReceipt.sha256.toLowerCase()
          : undefined;
        const sha256 = effectiveOk && typeof receipt?.sha256 === 'string' && SHA256_HEX.test(receipt.sha256)
          ? receipt.sha256.toLowerCase()
          : prevSha256;
        const sizeBytes = effectiveOk && typeof receipt?.size_bytes === 'number'
          ? receipt.size_bytes
          : (typeof prevReceipt.size_bytes === 'number' ? prevReceipt.size_bytes : undefined);
        const hasGDriveId = prevReceipt.has_gdrive_file_id === true || typeof prevReceipt.gdrive_file_id === 'string';
        const hasMacPath = effectiveOk
          ? (typeof receipt?.path === 'string' && receipt.path.length > 0)
          : prevReceipt.has_mac_path === true;
        const progressReceipt: Record<string, unknown> = {
          target: 'both',
          destinations: {
            gdrive: gdriveState,
            mac: effectiveOk ? 'done' : 'failed',
          },
          has_gdrive_file_id: hasGDriveId,
          has_mac_path: hasMacPath,
          ...(sha256 ? { sha256 } : {}),
          ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
          error_code: effectiveOk ? null : 'mac_dispatch_failed',
        };

        if (effectiveOk && gdriveState === 'done') {
          finalizedBoth = true;
          await tx`
            UPDATE action_proposals
               SET outcome = 'committed',
                   receipt = ${JSON.stringify(progressReceipt)}::text::jsonb
             WHERE id = ${updated!.action_proposal_id}
               AND outcome IS NULL
          `;
          await appendAuditEvent(tx, this.tenantId, {
            actorId: deviceId,
            actorKind: 'system',
            action: 'pdf.filed_both',
            outcome: 'committed',
            contentHash: sha256 ?? null,
            detail: {
              contract: true,
              actor: 'system',
              job_id: jobId,
              action_proposal_id: updated!.action_proposal_id,
              device_id: deviceId,
              action_type: updated!.action_type,
              target: 'both',
            },
            receipt: progressReceipt as never,
          });
        } else {
          // Do NOT prematurely finalize action_proposals when Drive is still pending or Mac failed transiently.
          await appendAuditEvent(tx, this.tenantId, {
            actorId: deviceId,
            actorKind: 'system',
            action: effectiveOk ? 'pdf.mac_done' : 'pdf.mac_failed',
            outcome: effectiveOk ? 'committed' : 'failed',
            contentHash: sha256 ?? null,
            reason: effectiveOk ? null : 'mac_dispatch_failed',
            detail: {
              contract: true,
              actor: 'system',
              job_id: jobId,
              action_proposal_id: updated!.action_proposal_id,
              device_id: deviceId,
              action_type: updated!.action_type,
              target: 'both',
            },
            receipt: progressReceipt as never,
          });
        }
      } else {
        const parentOutcome = effectiveOk ? 'committed' : 'failed';
        const parentReceipt = {
          provider: 'mac_helper',
          at: now.toISOString(),
          job_id: jobId,
          ok: effectiveOk,
        };
        await tx`
          UPDATE action_proposals
             SET outcome = ${parentOutcome},
                 receipt = ${JSON.stringify(parentReceipt)}::text::jsonb
           WHERE id = ${updated!.action_proposal_id}
             AND outcome IS NULL
        `;
      }

      // If this helper job failed (and isn't a retryable target='both' partial step), transitively fail waiting dependents.
      if (!effectiveOk && !isBothPdf) {
        await this.failWaitingDependents(tx, deviceId, updated!.action_proposal_id, now);
      } else if (effectiveOk && (!isBothPdf || finalizedBoth)) {
        // If this helper job succeeded (and for target='both', both destinations are now done), settle waiting dependents:
        // - gdrive-only pdf.file -> stay outcome = NULL for server-side Google Drive runner
        // - helper actions -> validate target_device_id and enqueue into helper_jobs
        // - mail runner / mail cleanup actions -> stay outcome = NULL for their runner
        // - other legacy/non-runner actions -> settle as committed
        const waiting = await tx<{ id: string; action_type: ActionType; action_hash: string; params: Record<string, unknown> }[]>`
          SELECT id, action_type, action_hash, params
            FROM action_proposals
           WHERE state = 'approved'
             AND outcome IS NULL
             AND params ->> 'after_action_id' = ${updated!.action_proposal_id}::text
        `;
        for (const dep of waiting) {
          if (dep.action_type === 'pdf.file' && dep.params?.target === 'gdrive') {
            continue;
          }
          if (HELPER_ACTION_TYPES.has(dep.action_type as HelperActionType)) {
            let depTargetDeviceId: string | null = null;
            if (dep.params.device_id !== undefined) {
              const rawTarget = typeof dep.params.device_id === 'string' ? dep.params.device_id.trim().toLowerCase() : '';
              const [dev] = UUID.test(rawTarget)
                ? await tx<{ id: string }[]>`SELECT id FROM helper_devices WHERE id = ${rawTarget} AND revoked_at IS NULL`
                : [];
              if (!dev) {
                const revokedReceipt = {
                  provider: 'server',
                  at: now.toISOString(),
                  response: 'the target helper device is no longer paired',
                };
                await tx`
                  UPDATE action_proposals
                     SET outcome = 'failed',
                         receipt = ${JSON.stringify(revokedReceipt)}::text::jsonb
                   WHERE id = ${dep.id} AND outcome IS NULL
                `;
                await appendAuditEvent(tx, this.tenantId, {
                  actorId: deviceId,
                  actorKind: 'system',
                  action: dep.action_type,
                  outcome: 'failed',
                  contentHash: dep.action_hash,
                  reason: 'target helper device is not paired',
                  detail: { contract: true, action_proposal_id: dep.id },
                });
                await this.failWaitingDependents(tx, deviceId, dep.id, now);
                continue;
              }
              depTargetDeviceId = dev.id;
            }
            const depJobId = uuidv7();
            const inserted = await tx<{ id: string }[]>`
              INSERT INTO helper_jobs (
                id, tenant_id, action_proposal_id, action_type, params, state, target_device_id, created_at
              )
              VALUES (
                ${depJobId},
                ${this.tenantId},
                ${dep.id},
                ${dep.action_type},
                ${JSON.stringify(dep.params)}::text::jsonb,
                'queued',
                ${depTargetDeviceId},
                ${now}
              )
              ON CONFLICT (tenant_id, action_proposal_id) DO NOTHING
              RETURNING id
            `;
            if (inserted.length > 0) {
              await appendAuditEvent(tx, this.tenantId, {
                actorId: deviceId,
                actorKind: 'system',
                action: 'helper.job_queued',
                outcome: 'committed',
                detail: {
                  contract: true,
                  job_id: depJobId,
                  action_proposal_id: dep.id,
                  action_type: dep.action_type,
                },
              });
            }
          } else if (!isMailRunnerAction(dep.action_type) && !isMailCleanup(dep.action_type)) {
            const depReceipt = { provider: 'server', at: now.toISOString(), response: 'approved; carried out by server' };
            await tx`
              UPDATE action_proposals
                 SET outcome = 'committed',
                     receipt = ${JSON.stringify(depReceipt)}::text::jsonb
               WHERE id = ${dep.id} AND outcome IS NULL
            `;
            await appendAuditEvent(tx, this.tenantId, {
              actorId: deviceId,
              actorKind: 'system',
              action: dep.action_type,
              outcome: 'committed',
              contentHash: dep.action_hash,
              reason: 'prerequisite succeeded',
              detail: { contract: true, action_proposal_id: dep.id, after_action_id: updated!.action_proposal_id },
            });
          }
        }
      }

      // Never-purged audit_events carries ONLY structured metadata (no raw receipt or free-form error text; CWE-532).
      await appendAuditEvent(tx, this.tenantId, {
        actorId: deviceId,
        actorKind: 'system',
        action: effectiveOk ? 'helper.job_succeeded' : 'helper.job_failed',
        outcome: effectiveOk ? 'committed' : 'failed',
        detail: {
          contract: true,
          job_id: jobId,
          action_proposal_id: updated!.action_proposal_id,
          device_id: deviceId,
          action_type: updated!.action_type,
          ok: effectiveOk,
        },
      });

      return toJob(updated!);
    });
  }

  private async failWaitingDependents(
    tx: TransactionSql,
    actorId: string,
    rootProposalId: string,
    now: Date,
  ): Promise<void> {
    const failReceipt = {
      provider: 'server',
      at: now.toISOString(),
      response: 'the action it waited for did not succeed',
    };
    const queue = [rootProposalId];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      const failedDependents = await tx<{ id: string; action_type: string; action_hash: string }[]>`
        UPDATE action_proposals
           SET outcome = 'failed',
               receipt = ${JSON.stringify(failReceipt)}::text::jsonb
         WHERE state = 'approved'
           AND outcome IS NULL
           AND params ->> 'after_action_id' = ${parentId}::text
        RETURNING id, action_type, action_hash
      `;
      for (const dep of failedDependents) {
        queue.push(dep.id);
        await appendAuditEvent(tx, this.tenantId, {
          actorId,
          actorKind: 'system',
          action: dep.action_type,
          outcome: 'failed',
          contentHash: dep.action_hash,
          reason: 'prerequisite did not succeed',
          detail: { contract: true, action_proposal_id: dep.id, after_action_id: parentId },
        });
      }
    }
  }

  private async storeIdempotentError(
    tx: TransactionSql,
    key: string,
    method: string,
    err: ApiError,
    now: Date,
  ): Promise<void> {
    const envelope: IdempotencyEnvelope = {
      method,
      error: {
        status: err.status,
        code: err.code,
        message: err.message,
        extra: {
          ...(err.facet !== undefined ? { facet: err.facet } : {}),
          ...(err.record_id !== undefined ? { record_id: err.record_id } : {}),
          ...(err.kind !== undefined ? { kind: err.kind } : {}),
          ...(err.current !== undefined ? { current: err.current } : {}),
        },
      },
    };
    await tx`
      INSERT INTO idempotency_keys (tenant_id, key, ok, response, created_at)
      VALUES (${this.tenantId}, ${key}, false, ${tx.json(envelope as never)}, ${now})
    `;
  }
}
