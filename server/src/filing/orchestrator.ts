// GB5 (V2-10, V2-25): Unified GDrive | Mac | Both filing coordinator.
// - All writes require an approved §11 `pdf.file` action proposal and kill switch OFF.
// - No server-side qpdf: Mac unlocking stays strictly on the Mac helper (GB1).
// - Zero DB schema migrations: intermediate multi-step progress (e.g. `gdrive: 'done', mac: 'pending'`)
//   is appended to canonical `audit_events` (`detail.action_proposal_id`, non-identifying `receipt`)
//   while leaving `action_proposals.outcome` and `action_proposals.receipt` BOTH NULL (obeying
//   `CHECK ((outcome IS NULL) = (receipt IS NULL))` and the write-once `check_action_decision()` trigger).
//   `action_proposals` is finalized ONLY once ALL requested destinations are done (or hard terminal failure).
// - Lock ordering: `audit_heads` FIRST, then `action_proposals FOR UPDATE` (matches ServerApi & DevicePairingService).
// - Never-purged `audit_events.receipt` stores ONLY non-identifying structured metadata (no raw filenames,
//   `mac_path`, `gdrive_folder_path`, entity/doc names, or `gdrive_file_id`).
// - Deduplicates concurrent executions per `proposal.id`.
// - Stores ONLY structured error codes in audit receipts (never raw `err.message`).
// - Always wipes in-flight PDF byte buffers via `.fill(0)` in `finally`.
import type { Sql } from 'postgres';
import type { ActionProposal, FilingTarget, KillSwitchState } from '../../../web/src/api/contract.js';
import { appendAuditEvent } from '../db/audit.js';
import type { Json } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import type { ServerApi } from '../records/ServerApi.js';
import { GDriveApiError, hashPdfBytes, wipeBuffer, type GDriveClient } from './gdrive.js';
import {
  assertAllowedFilingPath,
  buildDocumentFileName,
  buildFilingFolderPath,
  FilingPathError,
  sanitizeDirectPdfFileName,
} from './indiaFy.js';
import { ServerPdfUnlockError, type ServerPdfUnlocker } from './serverPdfUnlock.js';

export type DestinationStatus = 'pending' | 'done' | 'failed';
export type FilingAuditAction =
  | 'pdf.filed_gdrive'
  | 'pdf.filed_mac'
  | 'pdf.filed_both'
  | 'pdf.mac_queued'
  | 'pdf.mac_done'
  | 'pdf.mac_failed'
  | 'pdf.filing_failed';

export type FilingErrorCode =
  | 'gdrive_upload_failed'
  | 'gdrive_unauthorized'
  | 'hash_mismatch'
  | 'mac_dispatch_failed'
  | 'mac_pending_retry'
  | 'kill_switch_on'
  | 'password_unlock_required'
  | 'pdf_unlock_invalid_password'
  | 'pdf_unlock_payload_too_large'
  | 'pdf_unlock_failed';

export interface UnifiedFilingReceipt {
  target: FilingTarget;
  gdrive_file_id?: string;
  gdrive_folder_path?: string;
  mac_path?: string;
  sha256?: string;
  size_bytes?: number;
  filed_at?: string;
  has_gdrive_file_id?: boolean;
  has_mac_path?: boolean;
  destinations: Partial<Record<'gdrive' | 'mac', DestinationStatus>>;
  error_code?: FilingErrorCode | null;
}

/**
 * Strips all erasable/identifying fields (raw filenames, paths, Drive file IDs)
 * before writing to never-purged `audit_events.receipt`.
 */
export function toNonIdentifyingAuditReceipt(receipt: UnifiedFilingReceipt): Record<string, unknown> {
  return {
    target: receipt.target,
    destinations: { ...receipt.destinations },
    has_gdrive_file_id: receipt.has_gdrive_file_id === true || Boolean(receipt.gdrive_file_id),
    has_mac_path: receipt.has_mac_path === true || Boolean(receipt.mac_path),
    ...(receipt.sha256 ? { sha256: receipt.sha256 } : {}),
    ...(receipt.size_bytes !== undefined ? { size_bytes: receipt.size_bytes } : {}),
    ...(receipt.error_code !== undefined ? { error_code: receipt.error_code } : {}),
  };
}

export interface FilingProposalStore {
  createActionProposal: ServerApi['createActionProposal'];
  getActionProposal(id: string): Promise<ActionProposal | null>;
  getKillSwitch(): Promise<KillSwitchState>;
  /** Reads latest intermediate filing progress receipt from canonical `audit_events` (or `proposal.receipt` if finalized). */
  getLatestProgress(proposalId: string): Promise<UnifiedFilingReceipt | null>;
  /**
   * Appends intermediate progress strictly to canonical `audit_events` (non-identifying metadata only).
   * Leaves `action_proposals.outcome` and `action_proposals.receipt` NULL to obey
   * `CHECK ((outcome IS NULL) = (receipt IS NULL))` and the write-once trigger.
   */
  recordProgressEvent(opts: {
    proposalId: string;
    aboutRecordId: string | null;
    receipt: UnifiedFilingReceipt;
    auditAction: FilingAuditAction;
    auditOutcome: 'committed' | 'failed';
    reason?: FilingErrorCode | null;
  }): Promise<ActionProposal | null | void>;
  /**
   * Finalizes the canonical `action_proposals` row ONCE (`WHERE outcome IS NULL`)
   * with both non-null `outcome` and non-null `receipt`, plus its final non-identifying `audit_events` row.
   */
  finalizeActionOutcome(opts: {
    proposalId: string;
    receipt: UnifiedFilingReceipt;
    outcome: 'committed' | 'failed';
    auditAction: FilingAuditAction;
    reason?: FilingErrorCode | null;
  }): Promise<ActionProposal>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const FILING_PROGRESS_ACTIONS = [
  'pdf.filed_gdrive',
  'pdf.filed_mac',
  'pdf.filed_both',
  'pdf.mac_queued',
  'pdf.mac_done',
  'pdf.mac_failed',
  'pdf.filing_failed',
] as const;

function mergeDestinationState(
  prev: unknown,
  next: DestinationStatus | undefined,
): DestinationStatus | undefined {
  // Monotonic/sticky: once a destination is 'done', never downgrade it to 'pending' or 'failed'.
  if (prev === 'done' || next === 'done') return 'done';
  if (next === 'pending' || next === 'failed') return next;
  if (prev === 'pending' || prev === 'failed') return prev;
  return undefined;
}

/**
 * Merges incoming receipt monotonically over the latest persisted `audit_events` receipt
 * so concurrent Drive + Mac completions never overwrite `'done'` back to `'pending'`.
 */
export function mergeMonotonicReceipt(
  prevRaw: Record<string, unknown> | null | undefined,
  incoming: UnifiedFilingReceipt,
): UnifiedFilingReceipt {
  const prev = prevRaw ?? {};
  const prevDest = (prev.destinations && typeof prev.destinations === 'object')
    ? prev.destinations as Record<string, unknown>
    : {};
  const destinations: Partial<Record<'gdrive' | 'mac', DestinationStatus>> = {};
  const mergedGDrive = mergeDestinationState(prevDest.gdrive, incoming.destinations.gdrive);
  const mergedMac = mergeDestinationState(prevDest.mac, incoming.destinations.mac);
  if (mergedGDrive) destinations.gdrive = mergedGDrive;
  if (mergedMac) destinations.mac = mergedMac;

  const sha256 = incoming.sha256
    ?? (typeof prev.sha256 === 'string' ? prev.sha256 : undefined);
  const sizeBytes = incoming.size_bytes
    ?? (typeof prev.size_bytes === 'number' ? prev.size_bytes : undefined);
  const hasGDriveId = incoming.has_gdrive_file_id === true
    || Boolean(incoming.gdrive_file_id)
    || prev.has_gdrive_file_id === true
    || typeof prev.gdrive_file_id === 'string';
  const hasMacPath = incoming.has_mac_path === true
    || Boolean(incoming.mac_path)
    || prev.has_mac_path === true
    || typeof prev.mac_path === 'string';
  const allDone = incoming.target === 'both'
    ? (destinations.gdrive === 'done' && destinations.mac === 'done')
    : incoming.target === 'gdrive'
      ? destinations.gdrive === 'done'
      : destinations.mac === 'done';

  return {
    ...incoming,
    destinations,
    ...(hasGDriveId ? { has_gdrive_file_id: true } : {}),
    ...(hasMacPath ? { has_mac_path: true } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
    ...(allDone ? { error_code: null } : {}),
  };
}

interface ActionRow {
  id: string;
  action_type: ActionProposal['action_type'];
  params: Record<string, unknown>;
  action_hash: string;
  state: ActionProposal['state'];
  origin: ActionProposal['origin'];
  on_behalf_of: string | null;
  rationale: string;
  expires_at: Date;
  about_record_id: string | null;
  created_at: Date;
  decided_at: Date | null;
  outcome: ActionProposal['outcome'];
  receipt: Record<string, unknown> | null;
  owner_note: string | null;
}

function rowToProposal(row: ActionRow): ActionProposal {
  return {
    id: row.id,
    action_type: row.action_type,
    params: row.params,
    action_hash: row.action_hash,
    state: row.state,
    origin: row.origin,
    on_behalf_of: row.on_behalf_of,
    rationale: row.rationale,
    expires_at: row.expires_at.toISOString(),
    about_record_id: row.about_record_id,
    created_at: row.created_at.toISOString(),
    decided_at: row.decided_at ? row.decided_at.toISOString() : null,
    outcome: row.outcome,
    receipt: row.receipt,
    owner_note: row.owner_note,
  };
}

/**
 * Production FilingProposalStore backed strictly by the existing canonical
 * `action_proposals` and `audit_events` tables (V2-25: zero schema migrations, zero parallel tables).
 */
export function createDbFilingStore(sql: Sql, tenantId: string, api: ServerApi): FilingProposalStore {
  return {
    createActionProposal: api.createActionProposal.bind(api),
    async getActionProposal(id: string): Promise<ActionProposal | null> {
      if (!UUID_RE.test(id)) return null;
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<ActionRow[]>`
          SELECT * FROM action_proposals WHERE id = ${id}::uuid LIMIT 1`;
        return row ? rowToProposal(row) : null;
      });
    },
    getKillSwitch: () => api.getKillSwitch(),
    async getLatestProgress(proposalId: string): Promise<UnifiedFilingReceipt | null> {
      if (!UUID_RE.test(proposalId)) return null;
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ receipt: Record<string, unknown> | null }[]>`
          SELECT receipt
            FROM audit_events
           WHERE detail ->> 'action_proposal_id' = ${proposalId}
             AND action = ANY(${[...FILING_PROGRESS_ACTIONS]}::text[])
             AND receipt IS NOT NULL
           ORDER BY seq DESC
           LIMIT 1`;
        return row?.receipt ? (row.receipt as unknown as UnifiedFilingReceipt) : null;
      });
    },
    async recordProgressEvent(opts): Promise<ActionProposal | null> {
      return withTenant(sql, tenantId, async (tx) => {
        // Canonical lock order: audit_heads FIRST before any row reads/locks (prevents 40P01 & TOCTOU races).
        await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${tenantId} FOR UPDATE`;

        const [prevRow] = await tx<{ receipt: Record<string, unknown> | null }[]>`
          SELECT receipt
            FROM audit_events
           WHERE detail ->> 'action_proposal_id' = ${opts.proposalId}
             AND action = ANY(${[...FILING_PROGRESS_ACTIONS]}::text[])
             AND receipt IS NOT NULL
           ORDER BY seq DESC
           LIMIT 1`;

        const merged = mergeMonotonicReceipt(prevRow?.receipt, opts.receipt);
        const safeAuditReceipt = toNonIdentifyingAuditReceipt(merged);
        const mergedComplete = merged.target === 'both'
          ? (merged.destinations.gdrive === 'done' && merged.destinations.mac === 'done')
          : merged.target === 'gdrive'
            ? merged.destinations.gdrive === 'done'
            : merged.destinations.mac === 'done';

        // If a concurrent destination finished while we awaited I/O, finalize atomically right here!
        if (mergedComplete && UUID_RE.test(opts.proposalId)) {
          const [locked] = await tx<ActionRow[]>`
            SELECT * FROM action_proposals
             WHERE id = ${opts.proposalId}::uuid
               AND action_type = 'pdf.file'
             FOR UPDATE`;
          if (locked && locked.outcome === null) {
            const finalAction: FilingAuditAction = merged.target === 'both'
              ? 'pdf.filed_both'
              : merged.target === 'gdrive'
                ? 'pdf.filed_gdrive'
                : 'pdf.filed_mac';
            const [updated] = await tx<ActionRow[]>`
              UPDATE action_proposals
                 SET outcome = 'committed',
                     receipt = ${JSON.stringify(merged)}::text::jsonb
               WHERE id = ${opts.proposalId}::uuid
                 AND outcome IS NULL
               RETURNING *`;
            if (updated) {
              await appendAuditEvent(tx, tenantId, {
                actorId: null,
                actorKind: 'system',
                action: finalAction,
                outcome: 'committed',
                recordId: updated.about_record_id,
                contentHash: merged.sha256 ?? null,
                reason: null,
                detail: {
                  contract: true,
                  actor: 'system',
                  action_proposal_id: updated.id,
                  target: merged.target,
                },
                receipt: safeAuditReceipt as Json,
              });
              return rowToProposal(updated);
            }
          }
          if (locked && locked.outcome !== null) {
            return rowToProposal(locked);
          }
        }

        await appendAuditEvent(tx, tenantId, {
          actorId: null,
          actorKind: 'system',
          action: opts.auditAction,
          outcome: opts.auditOutcome,
          recordId: opts.aboutRecordId,
          contentHash: merged.sha256 ?? null,
          reason: opts.reason ?? null,
          detail: {
            contract: true,
            actor: 'system',
            action_proposal_id: opts.proposalId,
            target: merged.target,
          },
          receipt: safeAuditReceipt as Json,
        });
        return null;
      });
    },
    async finalizeActionOutcome(opts): Promise<ActionProposal> {
      return withTenant(sql, tenantId, async (tx) => {
        // Lock audit_heads BEFORE action_proposals to match ServerApi and DevicePairingService (prevents 40P01).
        await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${tenantId} FOR UPDATE`;

        const [locked] = await tx<ActionRow[]>`
          SELECT * FROM action_proposals
           WHERE id = ${opts.proposalId}::uuid
             AND action_type = 'pdf.file'
           FOR UPDATE`;
        if (!locked) {
          throw new Error(`pdf.file action proposal not found: ${opts.proposalId}`);
        }
        if (locked.outcome !== null) {
          // Already finalized by another worker — return existing canonical state without tripping trigger.
          return rowToProposal(locked);
        }
        const [prevRow] = await tx<{ receipt: Record<string, unknown> | null }[]>`
          SELECT receipt
            FROM audit_events
           WHERE detail ->> 'action_proposal_id' = ${opts.proposalId}
             AND action = ANY(${[...FILING_PROGRESS_ACTIONS]}::text[])
             AND receipt IS NOT NULL
           ORDER BY seq DESC
           LIMIT 1`;
        const merged = mergeMonotonicReceipt(prevRow?.receipt, opts.receipt);
        const safeAuditReceipt = toNonIdentifyingAuditReceipt(merged);
        const [updated] = await tx<ActionRow[]>`
          UPDATE action_proposals
             SET outcome = ${opts.outcome},
                 receipt = ${JSON.stringify(merged)}::text::jsonb
           WHERE id = ${opts.proposalId}::uuid
             AND outcome IS NULL
           RETURNING *`;
        if (!updated) {
          throw new Error(`pdf.file action proposal could not be finalized: ${opts.proposalId}`);
        }
        await appendAuditEvent(tx, tenantId, {
          actorId: null,
          actorKind: 'system',
          action: opts.auditAction,
          outcome: opts.outcome,
          recordId: updated.about_record_id,
          contentHash: merged.sha256 ?? null,
          reason: opts.reason ?? null,
          detail: {
            contract: true,
            actor: 'system',
            action_proposal_id: updated.id,
            target: merged.target,
          },
          receipt: safeAuditReceipt as Json,
        });
        return rowToProposal(updated);
      });
    },
  };
}

export interface ProposeUnifiedFilingInput {
  mailId: string;
  attachmentName: string;
  attachmentHash: string;
  target: FilingTarget;
  workspace?: string;
  category?: string;
  permanent?: boolean;
  documentDate?: string | null;
  allowMissingDocumentDate?: boolean;
  fallbackDate?: string | null;
  entity?: string;
  docType?: string;
  shortRef?: string | null;
  extension?: string;
  /** Direct folder override; still strictly checked against Downloads/Desktop blocklist. */
  folder?: string;
  /** Direct filename override (strictly validated: YYYY-MM-DD prefix, non-hidden .pdf, no UUIDs/controls/reserved names, <= 255 UTF-8 bytes). */
  fileName?: string | null;
  passwordProtected?: boolean;
  /** W2-D4 opt-in: when true for password-protected gdrive-only proposals, allows canonical filename generation. */
  allowServerPdfUnlock?: boolean;
  rationale?: string;
  aboutRecordId?: string | null;
  idempotencyKey: string;
}

const VALID_TARGETS = new Set<FilingTarget>(['gdrive', 'mac', 'both']);

function assertValidTarget(target: unknown): FilingTarget {
  if (typeof target !== 'string' || !VALID_TARGETS.has(target as FilingTarget)) {
    throw new FilingPathError('Filing target must be one of "gdrive", "mac", or "both".');
  }
  return target as FilingTarget;
}

function resolveProposalTarget(rawTarget: unknown): FilingTarget {
  if (rawTarget === undefined || rawTarget === null) return 'mac';
  return assertValidTarget(rawTarget);
}

/**
 * Checks exact-depth confinement matching `server/src/pdf/filing.ts`:
 * saved file must sit directly inside `approvedFolder`, non-hidden `.pdf`, no forbidden/traversal segments.
 */
function isSafeDirectPdfUnderFolder(savedPath: string, approvedFolder: string): boolean {
  let folderNorm: string;
  let savedNorm: string;
  try {
    folderNorm = assertAllowedFilingPath(approvedFolder);
    savedNorm = assertAllowedFilingPath(savedPath);
  } catch {
    return false;
  }
  const folderSegs = folderNorm.split('/');
  const savedSegs = savedNorm.split('/');
  if (savedSegs.length !== folderSegs.length + 1) return false;
  for (let i = 0; i < folderSegs.length; i += 1) {
    if (savedSegs[i] !== folderSegs[i]) return false;
  }
  const fileName = savedSegs[savedSegs.length - 1]!;
  if (fileName.startsWith('.') || !fileName.toLowerCase().endsWith('.pdf') || fileName.length <= 4) {
    return false;
  }
  return true;
}

function classifyGDriveError(err: unknown): FilingErrorCode {
  if (err instanceof ServerPdfUnlockError) {
    if (err.code === 'invalid_password') return 'pdf_unlock_invalid_password';
    if (err.code === 'payload_too_large' || err.status === 413) return 'pdf_unlock_payload_too_large';
    return 'pdf_unlock_failed';
  }
  if (err instanceof GDriveApiError && err.status === 401) return 'gdrive_unauthorized';
  if (err instanceof Error && /hash mismatch/i.test(err.message)) return 'hash_mismatch';
  return 'gdrive_upload_failed';
}

/**
 * Creates a pending `pdf.file` ActionProposal.
 * NEVER writes to Google Drive or Mac directly; validates target and Downloads/Desktop blocklist.
 */
export async function proposeUnifiedFiling(
  store: Pick<FilingProposalStore, 'createActionProposal'>,
  input: ProposeUnifiedFilingInput,
): Promise<ActionProposal> {
  const target = assertValidTarget(input.target);
  const passwordProtected = input.passwordProtected === true;

  let folder: string;
  let fyFolder: string | undefined;
  let workspace: string | undefined;
  let category: string | undefined;
  const permanent = input.permanent === true;

  if (typeof input.folder === 'string' && input.folder.trim() !== '') {
    folder = assertAllowedFilingPath(input.folder);
    if (input.workspace) workspace = input.workspace.trim();
    if (input.category) category = input.category.trim();
    if (input.documentDate && !permanent) {
      const built = buildFilingFolderPath({
        workspace: workspace || 'General',
        documentDate: input.documentDate,
        category: category ?? 'General',
        permanent: false,
      });
      fyFolder = built.fyFolder ?? undefined;
    }
  } else if (input.workspace) {
    const built = buildFilingFolderPath({
      workspace: input.workspace,
      documentDate: input.documentDate ?? null,
      category: input.category ?? 'General',
      permanent,
      allowMissingDocumentDate: input.allowMissingDocumentDate === true,
      fallbackDate: input.fallbackDate ?? null,
    });
    folder = built.folderPath;
    fyFolder = built.fyFolder ?? undefined;
    workspace = input.workspace.trim();
    category = permanent ? undefined : (input.category?.trim() || 'General');
  } else {
    throw new FilingPathError('Either workspace or folder is required to propose filing.');
  }

  let resolvedFileName: string | null;
  if (passwordProtected) {
    // Password-protected PDFs are named AFTER they are unlocked (Decision A2 / checkActionParams).
    resolvedFileName = null;
  } else if (input.entity && input.docType) {
    if (input.extension !== undefined) {
      const normExt = input.extension.trim().replace(/^\.+/, '').toLowerCase();
      if (normExt !== 'pdf') {
        throw new FilingPathError('Unified pdf.file filing only supports the .pdf extension.');
      }
    }
    resolvedFileName = buildDocumentFileName({
      documentDate: input.documentDate ?? null,
      allowMissingDocumentDate: input.allowMissingDocumentDate === true,
      fallbackDate: input.fallbackDate ?? null,
      entity: input.entity,
      docType: input.docType,
      shortRef: input.shortRef ?? null,
      ...(input.extension !== undefined ? { extension: input.extension } : {}),
    });
  } else if (typeof input.fileName === 'string' && input.fileName.trim() !== '') {
    resolvedFileName = sanitizeDirectPdfFileName(input.fileName);
  } else {
    throw new FilingPathError('Provide entity + docType (or fileName) for non-password PDFs.');
  }

  const targetLabel = target === 'both'
    ? 'Google Drive and Mac'
    : target === 'gdrive'
      ? 'Google Drive'
      : 'Mac';

  const rationale = input.rationale?.trim()
    || (passwordProtected
      ? `File password-protected PDF (${resolvedFileName ?? input.attachmentName}) to "${folder}" on ${targetLabel} after unlock.`
      : `File ${resolvedFileName} to "${folder}" on ${targetLabel}.`);

  return store.createActionProposal(
    'pdf.file',
    {
      mail_id: input.mailId,
      attachment_name: input.attachmentName,
      attachment_hash: input.attachmentHash,
      folder,
      naming: 'iso_date_content',
      file_name: resolvedFileName,
      password_protected: passwordProtected,
      target,
      ...(fyFolder !== undefined ? { fy_folder: fyFolder } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(permanent ? { permanent: true } : {}),
    },
    rationale,
    input.aboutRecordId ?? null,
    input.idempotencyKey,
  );
}

export interface MacEnqueueOutcome {
  status: 'pending' | 'done';
  macPath?: string;
}

export interface ExecuteFilingDeps {
  store: FilingProposalStore;
  gdrive?: GDriveClient;
  fetchPdfBytes?: (proposal: ActionProposal) => Promise<Buffer>;
  /** Required for password-protected `target: 'both'` after Mac unlock (never reuses encrypted Gmail bytes). */
  fetchUnlockedPdfBytes?: (proposal: ActionProposal) => Promise<Buffer>;
  /** W2-D4 opt-in flag (defaults to false — Mac-only qpdf remains default). */
  allowServerPdfUnlock?: boolean | (() => Promise<boolean>);
  /** W2-D4 optional in-memory PyMuPDF unlock client (only used when allowServerPdfUnlock === true). */
  serverPdfUnlocker?: ServerPdfUnlocker;
  /** W2-D4 optional sealed password resolver (only invoked when allowServerPdfUnlock === true). */
  resolvePdfPassword?: (proposal: ActionProposal) => Promise<string | null>;
  enqueueMacFiling?: (proposal: ActionProposal) => Promise<MacEnqueueOutcome>;
  now?: () => Date;
}

export interface ExecuteFilingOutcome {
  proposal: ActionProposal;
  receipt: UnifiedFilingReceipt;
  skippedGDrive: boolean;
  skippedMac: boolean;
}

function normalizeReceipt(raw: Record<string, unknown> | UnifiedFilingReceipt | null, target: FilingTarget): UnifiedFilingReceipt {
  if (!raw || typeof raw !== 'object') {
    return {
      target,
      destinations: {
        ...(target === 'gdrive' || target === 'both' ? { gdrive: 'pending' as const } : {}),
        ...(target === 'mac' || target === 'both' ? { mac: 'pending' as const } : {}),
      },
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawDest = (obj.destinations && typeof obj.destinations === 'object')
    ? obj.destinations as Record<string, unknown>
    : {};
  const destinations: Partial<Record<'gdrive' | 'mac', DestinationStatus>> = {};
  if (rawDest.gdrive === 'done' || rawDest.gdrive === 'pending' || rawDest.gdrive === 'failed') {
    destinations.gdrive = rawDest.gdrive;
  } else if (target === 'gdrive' || target === 'both') {
    destinations.gdrive = 'pending';
  }
  if (rawDest.mac === 'done' || rawDest.mac === 'pending' || rawDest.mac === 'failed') {
    destinations.mac = rawDest.mac;
  } else if (target === 'mac' || target === 'both') {
    destinations.mac = 'pending';
  }
  return {
    target,
    ...(typeof obj.gdrive_file_id === 'string' ? { gdrive_file_id: obj.gdrive_file_id } : {}),
    ...(typeof obj.gdrive_folder_path === 'string' ? { gdrive_folder_path: obj.gdrive_folder_path } : {}),
    ...(typeof obj.mac_path === 'string' ? { mac_path: obj.mac_path } : {}),
    ...(typeof obj.sha256 === 'string' ? { sha256: obj.sha256 } : {}),
    ...(typeof obj.size_bytes === 'number' ? { size_bytes: obj.size_bytes } : {}),
    ...(typeof obj.filed_at === 'string' ? { filed_at: obj.filed_at } : {}),
    ...(obj.has_gdrive_file_id === true || typeof obj.gdrive_file_id === 'string'
      ? { has_gdrive_file_id: true }
      : {}),
    ...(obj.has_mac_path === true || typeof obj.mac_path === 'string'
      ? { has_mac_path: true }
      : {}),
    destinations,
    ...(typeof obj.error_code === 'string' || obj.error_code === null
      ? { error_code: obj.error_code as FilingErrorCode | null }
      : {}),
  };
}

// Per-proposal in-flight execution dedup so concurrent callers cannot double-upload to Drive.
const inFlightExecutions = new Map<string, Promise<ExecuteFilingOutcome>>();

/**
 * Executes an approved `pdf.file` action proposal across Google Drive, Mac, or Both.
 * - Rejects unapproved proposals and blocks execution when kill switch is ON.
 * - Re-validates Downloads/Desktop blocklist before any write.
 * - Deduplicates concurrent calls for the same `proposalId`.
 * - Intermediate multi-step progress is appended strictly to `audit_events` (non-identifying metadata only).
 * - Guarantees partial-failure idempotency and keeps transient/401/5xx Drive failures retryable.
 * - Defers GDrive until after Mac unlock when `passwordProtected && target === 'both'`, requiring explicit
 *   `fetchUnlockedPdfBytes` so raw encrypted Gmail bytes are never uploaded by mistake.
 * - Zeroes in-flight PDF buffers via `.fill(0)` in `finally`.
 */
export async function executeApprovedFiling(
  deps: ExecuteFilingDeps,
  proposalId: string,
): Promise<ExecuteFilingOutcome> {
  const existing = inFlightExecutions.get(proposalId);
  if (existing) return existing;

  const run = runExecuteApprovedFiling(deps, proposalId).finally(() => {
    if (inFlightExecutions.get(proposalId) === run) {
      inFlightExecutions.delete(proposalId);
    }
  });
  inFlightExecutions.set(proposalId, run);
  return run;
}

async function runExecuteApprovedFiling(
  deps: ExecuteFilingDeps,
  proposalId: string,
): Promise<ExecuteFilingOutcome> {
  const proposal = await deps.store.getActionProposal(proposalId);
  if (!proposal) {
    throw new Error(`Action proposal not found: ${proposalId}`);
  }
  if (proposal.action_type !== 'pdf.file') {
    throw new Error('executeApprovedFiling only handles pdf.file action proposals.');
  }
  if (proposal.state !== 'approved') {
    throw new Error('PDF filing requires an approved action proposal before anything can be written.');
  }
  if (proposal.outcome === 'failed') {
    throw new Error('Cannot execute a PDF filing proposal that has already failed.');
  }

  const killSwitch = await deps.store.getKillSwitch();
  if (killSwitch.on) {
    throw new Error('Kill switch is ON: PDF filing execution is paused.');
  }

  const rawFolder = typeof proposal.params.folder === 'string' ? proposal.params.folder : '';
  const safeFolder = assertAllowedFilingPath(rawFolder);
  const target = resolveProposalTarget(proposal.params.target);
  const expectedHash = typeof proposal.params.attachment_hash === 'string'
    ? proposal.params.attachment_hash.trim().toLowerCase()
    : '';
  const fileName = typeof proposal.params.file_name === 'string' && proposal.params.file_name.trim()
    ? proposal.params.file_name.trim()
    : (typeof proposal.params.attachment_name === 'string' ? proposal.params.attachment_name.trim() : 'document.pdf');
  const isPasswordProtected = proposal.params.password_protected === true;
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();

  // Prefer canonical finalized receipt if set; otherwise read latest intermediate progress from audit_events.
  const latestProgress = proposal.receipt
    ? (proposal.receipt as unknown as UnifiedFilingReceipt)
    : await deps.store.getLatestProgress(proposal.id);
  let receipt = normalizeReceipt(latestProgress, target);
  let currentProposal = proposal;
  let skippedGDrive = false;
  let skippedMac = false;

  // Password-protected PDFs with target === 'both' defer GDrive until Mac finishes unlocking.
  const deferGDriveForMacUnlock = isPasswordProtected
    && target === 'both'
    && receipt.destinations.mac !== 'done';

  // --- Step 1: Google Drive destination (when target is 'gdrive' or 'both') ---
  if (target === 'gdrive' || target === 'both') {
    if (receipt.destinations.gdrive === 'done') {
      skippedGDrive = true;
    } else if (deferGDriveForMacUnlock) {
      skippedGDrive = true;
    } else {
      if (!deps.gdrive) {
        throw new Error('Google Drive filing requires a configured gdrive client.');
      }
      const serverUnlockAllowed = typeof deps.allowServerPdfUnlock === 'function'
        ? await deps.allowServerPdfUnlock()
        : deps.allowServerPdfUnlock === true;
      const useServerInMemoryUnlock = Boolean(
        isPasswordProtected
        && target === 'gdrive'
        && serverUnlockAllowed
        && deps.serverPdfUnlocker,
      );
      if (isPasswordProtected && target === 'gdrive' && !useServerInMemoryUnlock) {
        throw new Error('Password-protected PDFs must be unlocked on your Mac helper first (no server-side qpdf).');
      }
      const byteFetcher = isPasswordProtected && !useServerInMemoryUnlock
        ? deps.fetchUnlockedPdfBytes
        : deps.fetchPdfBytes;
      if (!byteFetcher) {
        throw new Error(
          isPasswordProtected && !useServerInMemoryUnlock
            ? 'Password-protected target="both" filing requires explicit fetchUnlockedPdfBytes after Mac unlock.'
            : 'Google Drive filing requires fetchPdfBytes.',
        );
      }

      let bytes: Buffer | null = null;
      let gdriveUploaded = false;
      let abortedByKillSwitch = false;
      try {
        if (useServerInMemoryUnlock) {
          let encryptedBytes: Buffer | null = null;
          try {
            encryptedBytes = await byteFetcher(proposal);
            if (expectedHash && hashPdfBytes(encryptedBytes) !== expectedHash) {
              throw new Error('Attachment SHA-256 hash mismatch before server-side PDF unlock.');
            }
            const password = deps.resolvePdfPassword
              ? await deps.resolvePdfPassword(proposal)
              : null;
            const unlocked = await deps.serverPdfUnlocker!.unlockInMemory({
              encryptedBytes,
              password,
              returnUnlockedPdf: true,
            });
            if (!unlocked.unlockedPdfBytes || unlocked.unlockedPdfBytes.length === 0) {
              throw new Error('Server-side PDF unlock did not produce unlocked PDF bytes.');
            }
            bytes = unlocked.unlockedPdfBytes;
          } finally {
            if (encryptedBytes) wipeBuffer(encryptedBytes);
          }
        } else {
          bytes = await byteFetcher(proposal);
        }
        // Recheck kill switch AFTER awaiting byte fetch, immediately before creating Drive folders / uploading.
        if ((await deps.store.getKillSwitch()).on) {
          abortedByKillSwitch = true;
          await deps.store.recordProgressEvent({
            proposalId: proposal.id,
            aboutRecordId: proposal.about_record_id,
            receipt: {
              ...receipt,
              destinations: { ...receipt.destinations, gdrive: 'pending' },
              error_code: 'kill_switch_on',
            },
            auditAction: 'pdf.filing_failed',
            auditOutcome: 'failed',
            reason: 'kill_switch_on',
          });
          throw new Error('Kill switch is ON: PDF filing execution is paused.');
        }
        const actualSha256 = hashPdfBytes(bytes);
        if (isPasswordProtected && target === 'both') {
          if (!receipt.sha256 || !SHA256_HEX_RE.test(receipt.sha256)) {
            throw new Error('Missing recorded Mac unlocked PDF SHA-256 hash before Google Drive upload.');
          }
          if (actualSha256 !== receipt.sha256.toLowerCase()) {
            throw new Error('Unlocked PDF SHA-256 hash mismatch against recorded Mac filing receipt.');
          }
        } else if (!isPasswordProtected && expectedHash && actualSha256 !== expectedHash) {
          throw new Error('Attachment SHA-256 hash mismatch before Google Drive upload.');
        }
        const uploadFileName = useServerInMemoryUnlock && !proposal.params.file_name
          ? buildDocumentFileName({
              documentDate: nowIso().slice(0, 10),
              entity: typeof proposal.params.workspace === 'string' && proposal.params.workspace.trim()
                ? proposal.params.workspace.trim()
                : 'Document',
              docType: typeof proposal.params.category === 'string' && proposal.params.category.trim()
                ? proposal.params.category.trim()
                : fileName.replace(/\.pdf$/i, '') || 'PDF',
            })
          : fileName;
        const uploaded = await deps.gdrive.uploadPdf({
          folderPath: safeFolder,
          fileName: uploadFileName,
          bytes,
          sha256: actualSha256,
        });
        gdriveUploaded = true;
        receipt = {
          ...receipt,
          target,
          gdrive_file_id: uploaded.fileId,
          gdrive_folder_path: uploaded.folderPath,
          has_gdrive_file_id: true,
          sha256: uploaded.sha256,
          size_bytes: uploaded.sizeBytes,
          filed_at: receipt.filed_at ?? nowIso(),
          destinations: {
            ...receipt.destinations,
            gdrive: 'done',
          },
          error_code: null,
        };
      } catch (err) {
        // Never overwrite `destinations.gdrive = 'done'` with 'failed' after uploadPdf() succeeded,
        // and never duplicate-log a kill_switch_on abort as gdrive_upload_failed!
        if (gdriveUploaded || abortedByKillSwitch) throw err;
        const code = classifyGDriveError(err);
        receipt = {
          ...receipt,
          destinations: {
            ...receipt.destinations,
            gdrive: 'failed',
          },
          error_code: code,
        };
        // Seal outcome = 'failed' on terminal hash_mismatch or permanent server PDF unlock failures; keep transient/401/5xx retryable!
        const isTerminalFailure = target === 'gdrive' && (
          code === 'hash_mismatch'
          || code === 'pdf_unlock_invalid_password'
          || code === 'pdf_unlock_payload_too_large'
        );
        if (isTerminalFailure) {
          currentProposal = await deps.store.finalizeActionOutcome({
            proposalId: proposal.id,
            receipt,
            outcome: 'failed',
            auditAction: 'pdf.filing_failed',
            reason: code,
          });
        } else {
          await deps.store.recordProgressEvent({
            proposalId: proposal.id,
            aboutRecordId: proposal.about_record_id,
            receipt,
            auditAction: 'pdf.filing_failed',
            auditOutcome: 'failed',
            reason: code,
          });
        }
        throw err;
      } finally {
        wipeBuffer(bytes);
        bytes = null;
      }

      // Persist GDrive success outside the upload catch so a DB blip never flips gdrive to 'failed'.
      const allDone = target === 'gdrive' || receipt.destinations.mac === 'done';
      if (allDone) {
        currentProposal = await deps.store.finalizeActionOutcome({
          proposalId: proposal.id,
          receipt,
          outcome: 'committed',
          auditAction: target === 'both' ? 'pdf.filed_both' : 'pdf.filed_gdrive',
        });
      } else {
        const maybeFinalized = await deps.store.recordProgressEvent({
          proposalId: proposal.id,
          aboutRecordId: proposal.about_record_id,
          receipt,
          auditAction: 'pdf.filed_gdrive',
          auditOutcome: 'committed',
        });
        if (maybeFinalized) {
          currentProposal = maybeFinalized;
          receipt = normalizeReceipt(maybeFinalized.receipt, target);
        }
      }
    }
  }

  // --- Step 2: Mac destination (when target is 'mac' or 'both') ---
  if (target === 'mac' || target === 'both') {
    if (receipt.destinations.mac === 'done') {
      skippedMac = true;
    } else if (deps.enqueueMacFiling) {
      if ((await deps.store.getKillSwitch()).on) {
        receipt = {
          ...receipt,
          destinations: { ...receipt.destinations, mac: 'pending' },
          error_code: 'kill_switch_on',
        };
        await deps.store.recordProgressEvent({
          proposalId: proposal.id,
          aboutRecordId: proposal.about_record_id,
          receipt,
          auditAction: 'pdf.filing_failed',
          auditOutcome: 'failed',
          reason: 'kill_switch_on',
        });
        return { proposal: currentProposal, receipt, skippedGDrive, skippedMac };
      }

      try {
        const macOutcome = await deps.enqueueMacFiling(currentProposal);
        receipt = {
          ...receipt,
          target,
          ...(macOutcome.macPath ? { mac_path: macOutcome.macPath, has_mac_path: true } : {}),
          ...(macOutcome.status === 'done' && !receipt.filed_at ? { filed_at: nowIso() } : {}),
          destinations: {
            ...receipt.destinations,
            mac: macOutcome.status,
          },
          error_code: null,
        };
        const allDone = macOutcome.status === 'done'
          && (target === 'mac' || receipt.destinations.gdrive === 'done');
        if (allDone) {
          currentProposal = await deps.store.finalizeActionOutcome({
            proposalId: proposal.id,
            receipt,
            outcome: 'committed',
            auditAction: target === 'both' ? 'pdf.filed_both' : 'pdf.filed_mac',
          });
        } else {
          const maybeFinalized = await deps.store.recordProgressEvent({
            proposalId: proposal.id,
            aboutRecordId: proposal.about_record_id,
            receipt,
            auditAction: macOutcome.status === 'done' ? 'pdf.mac_done' : 'pdf.mac_queued',
            auditOutcome: 'committed',
            reason: deferGDriveForMacUnlock ? 'password_unlock_required' : null,
          });
          if (maybeFinalized) {
            currentProposal = maybeFinalized;
            receipt = normalizeReceipt(maybeFinalized.receipt, target);
          }
        }
      } catch {
        // Retryable Mac dispatch failure: leave action_proposals.outcome = NULL and preserve gdrive: 'done'!
        receipt = {
          ...receipt,
          destinations: {
            ...receipt.destinations,
            mac: 'pending',
          },
          error_code: 'mac_pending_retry',
        };
        const maybeFinalized = await deps.store.recordProgressEvent({
          proposalId: proposal.id,
          aboutRecordId: proposal.about_record_id,
          receipt,
          auditAction: 'pdf.filing_failed',
          auditOutcome: 'failed',
          reason: 'mac_pending_retry',
        });
        if (maybeFinalized) {
          currentProposal = maybeFinalized;
          receipt = normalizeReceipt(maybeFinalized.receipt, target);
        }
      }
    }
  }

  return {
    proposal: currentProposal,
    receipt,
    skippedGDrive,
    skippedMac,
  };
}

/**
 * Marks the Mac half of a `mac` or `both` filing proposal as verified and complete,
 * enforcing approval state, non-failed outcome, target eligibility, exact-depth folder
 * confinement, and SHA-256 verification.
 * Finalizes the single canonical `action_proposals` row ONCE when all requested destinations are `'done'`.
 */
export async function recordMacDestinationComplete(
  store: FilingProposalStore,
  proposalId: string,
  macReceipt: { path: string; sha256: string; sizeBytes?: number; unlocked?: boolean },
  now: () => Date = () => new Date(),
): Promise<ActionProposal> {
  const proposal = await store.getActionProposal(proposalId);
  if (!proposal || proposal.action_type !== 'pdf.file') {
    throw new Error(`pdf.file action proposal not found: ${proposalId}`);
  }
  if (proposal.state !== 'approved') {
    throw new Error('Cannot record Mac filing completion for an unapproved action proposal.');
  }
  if (proposal.outcome === 'failed') {
    throw new Error('Cannot record Mac filing completion on a proposal that already failed.');
  }

  const target = resolveProposalTarget(proposal.params.target);
  if (target !== 'mac' && target !== 'both') {
    throw new Error('Cannot record Mac filing completion for a Google Drive-only proposal.');
  }

  const approvedFolder = typeof proposal.params.folder === 'string' ? proposal.params.folder : '';
  if (!isSafeDirectPdfUnderFolder(macReceipt.path, approvedFolder)) {
    throw new FilingPathError('Mac filing receipt path must be a non-hidden .pdf directly inside the approved folder.');
  }

  if (typeof macReceipt.sha256 !== 'string' || !SHA256_HEX_RE.test(macReceipt.sha256)) {
    throw new Error('Mac filing receipt requires a valid 64-character hex SHA-256 digest.');
  }

  const isPasswordProtected = proposal.params.password_protected === true;
  const approvedHash = typeof proposal.params.attachment_hash === 'string'
    ? proposal.params.attachment_hash.trim().toLowerCase()
    : '';
  if (isPasswordProtected) {
    if (macReceipt.unlocked !== true) {
      throw new Error('Password-protected PDF receipt must confirm unlocked: true.');
    }
  } else if (!SHA256_HEX_RE.test(approvedHash) || macReceipt.sha256.toLowerCase() !== approvedHash) {
    throw new Error('Mac filing receipt SHA-256 does not match the approved attachment hash.');
  }

  const latestProgress = proposal.receipt
    ? (proposal.receipt as unknown as UnifiedFilingReceipt)
    : await store.getLatestProgress(proposal.id);
  const existing = normalizeReceipt(latestProgress, target);

  const normalizedMacPath = assertAllowedFilingPath(macReceipt.path);
  const nextReceipt: UnifiedFilingReceipt = {
    ...existing,
    target,
    mac_path: normalizedMacPath,
    has_mac_path: true,
    sha256: existing.sha256 ?? macReceipt.sha256.toLowerCase(),
    ...(macReceipt.sizeBytes !== undefined ? { size_bytes: macReceipt.sizeBytes } : {}),
    filed_at: existing.filed_at ?? now().toISOString(),
    destinations: {
      ...existing.destinations,
      mac: 'done',
    },
    error_code: null,
  };

  const allDone = target === 'mac' || nextReceipt.destinations.gdrive === 'done';
  if (allDone) {
    return store.finalizeActionOutcome({
      proposalId: proposal.id,
      receipt: nextReceipt,
      outcome: 'committed',
      auditAction: target === 'both' ? 'pdf.filed_both' : 'pdf.filed_mac',
    });
  }

  const maybeFinalized = await store.recordProgressEvent({
    proposalId: proposal.id,
    aboutRecordId: proposal.about_record_id,
    receipt: nextReceipt,
    auditAction: 'pdf.mac_done',
    auditOutcome: 'committed',
  });
  return maybeFinalized ?? proposal;
}
