// GB5 (V2-10, V2-25): Unified GDrive | Mac | Both filing coordinator.
// - All writes require an approved §11 `pdf.file` action proposal and kill switch OFF.
// - No server-side qpdf: Mac unlocking stays strictly on the Mac helper (GB1).
// - Uses the single canonical `action_proposals` row + `audit_events` for receipts and
//   partial-failure idempotency (e.g. `destinations: { gdrive: 'done', mac: 'pending' }`).
// - Always wipes in-flight PDF byte buffers via `.fill(0)` in `finally`.
import type { Sql } from 'postgres';
import type { ActionProposal, FilingTarget, KillSwitchState } from '../../../web/src/api/contract.js';
import { appendAuditEvent } from '../db/audit.js';
import type { Json } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import type { ServerApi } from '../records/ServerApi.js';
import { hashPdfBytes, wipeBuffer, type GDriveClient } from './gdrive.js';
import {
  assertAllowedFilingPath,
  buildDocumentFileName,
  buildFilingFolderPath,
  FilingPathError,
} from './indiaFy.js';

export type DestinationStatus = 'pending' | 'done' | 'failed';

export interface UnifiedFilingReceipt {
  target: FilingTarget;
  gdrive_file_id?: string;
  gdrive_folder_path?: string;
  mac_path?: string;
  sha256?: string;
  size_bytes?: number;
  filed_at?: string;
  destinations: Partial<Record<'gdrive' | 'mac', DestinationStatus>>;
  last_error?: string | null;
}

export interface FilingProposalStore {
  createActionProposal: ServerApi['createActionProposal'];
  getActionProposal(id: string): Promise<ActionProposal | null>;
  getKillSwitch(): Promise<KillSwitchState>;
  recordFilingProgress(opts: {
    proposalId: string;
    receipt: UnifiedFilingReceipt;
    outcome: 'committed' | 'failed' | null;
    auditAction: 'pdf.filed_gdrive' | 'pdf.filed_mac' | 'pdf.filed_both' | 'pdf.filing_failed';
    auditOutcome: 'committed' | 'failed';
    reason?: string | null;
  }): Promise<ActionProposal>;
}

/**
 * Production FilingProposalStore backed strictly by the existing canonical
 * `action_proposals` and `audit_events` tables (V2-25: zero duplicate/parallel tables).
 */
export function createDbFilingStore(sql: Sql, tenantId: string, api: ServerApi): FilingProposalStore {
  return {
    createActionProposal: api.createActionProposal.bind(api),
    async getActionProposal(id: string): Promise<ActionProposal | null> {
      const all = await api.listActionProposals({ include: 'all' });
      return all.find((p) => p.id === id) ?? null;
    },
    getKillSwitch: () => api.getKillSwitch(),
    async recordFilingProgress(opts): Promise<ActionProposal> {
      return withTenant(sql, tenantId, async (tx) => {
        const [updated] = await tx<{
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
        }[]>`
          UPDATE action_proposals
             SET outcome = ${opts.outcome},
                 receipt = ${JSON.stringify(opts.receipt)}::text::jsonb
           WHERE id = ${opts.proposalId}::uuid
             AND action_type = 'pdf.file'
           RETURNING *`;
        if (!updated) {
          throw new Error(`pdf.file action proposal not found: ${opts.proposalId}`);
        }
        await appendAuditEvent(tx, tenantId, {
          actorId: null,
          actorKind: 'system',
          action: opts.auditAction,
          outcome: opts.auditOutcome,
          recordId: updated.about_record_id,
          contentHash: opts.receipt.sha256 ?? null,
          reason: opts.reason ?? null,
          detail: {
            contract: true,
            actor: 'system',
            action_proposal_id: updated.id,
            target: opts.receipt.target,
          },
          receipt: opts.receipt as unknown as Json,
        });
        return {
          id: updated.id,
          action_type: updated.action_type,
          params: updated.params,
          action_hash: updated.action_hash,
          state: updated.state,
          origin: updated.origin,
          on_behalf_of: updated.on_behalf_of,
          rationale: updated.rationale,
          expires_at: updated.expires_at.toISOString(),
          about_record_id: updated.about_record_id,
          created_at: updated.created_at.toISOString(),
          decided_at: updated.decided_at ? updated.decided_at.toISOString() : null,
          outcome: updated.outcome,
          receipt: updated.receipt,
          owner_note: updated.owner_note,
        };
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
  /** Direct filename override (used when caller already formatted document-date filename). */
  fileName?: string | null;
  passwordProtected?: boolean;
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
    // Password-protected PDFs are unlocked and named strictly on the Mac helper (Decision A2).
    resolvedFileName = null;
  } else if (input.entity && input.docType) {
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
    const trimmed = input.fileName.trim();
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
      throw new FilingPathError('Filing filename must not contain path separators or traversal.');
    }
    resolvedFileName = trimmed;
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
      ? `File password-protected PDF (${input.attachmentName}) to "${folder}" on ${targetLabel} after unlock.`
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
  enqueueMacFiling?: (proposal: ActionProposal) => Promise<MacEnqueueOutcome>;
  now?: () => Date;
}

export interface ExecuteFilingOutcome {
  proposal: ActionProposal;
  receipt: UnifiedFilingReceipt;
  skippedGDrive: boolean;
  skippedMac: boolean;
}

function readExistingReceipt(proposal: ActionProposal, target: FilingTarget): UnifiedFilingReceipt {
  const raw = proposal.receipt;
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
    destinations,
    ...(typeof obj.last_error === 'string' || obj.last_error === null ? { last_error: obj.last_error } : {}),
  };
}

/**
 * Executes an approved `pdf.file` action proposal across Google Drive, Mac, or Both.
 * - Rejects unapproved proposals and blocks execution when kill switch is ON.
 * - Re-validates Downloads/Desktop blocklist before any write.
 * - Guarantees partial-failure idempotency: if GDrive succeeded and Mac failed/is offline
 *   on a `both` filing, retrying skips GDrive upload and only retries Mac.
 * - Zeroes in-flight PDF buffers via `.fill(0)` in `finally`.
 */
export async function executeApprovedFiling(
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

  const killSwitch = await deps.store.getKillSwitch();
  if (killSwitch.on) {
    throw new Error('Kill switch is ON: PDF filing execution is paused.');
  }

  const rawFolder = typeof proposal.params.folder === 'string' ? proposal.params.folder : '';
  const safeFolder = assertAllowedFilingPath(rawFolder);
  const target = typeof proposal.params.target === 'string'
    ? assertValidTarget(proposal.params.target)
    : 'mac';
  const expectedHash = typeof proposal.params.attachment_hash === 'string'
    ? proposal.params.attachment_hash.trim().toLowerCase()
    : '';
  const fileName = typeof proposal.params.file_name === 'string' && proposal.params.file_name.trim()
    ? proposal.params.file_name.trim()
    : (typeof proposal.params.attachment_name === 'string' ? proposal.params.attachment_name.trim() : 'document.pdf');
  const isPasswordProtected = proposal.params.password_protected === true;
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();

  let receipt = readExistingReceipt(proposal, target);
  let currentProposal = proposal;
  let skippedGDrive = false;
  let skippedMac = false;

  // --- Step 1: Google Drive destination (when target is 'gdrive' or 'both') ---
  if (target === 'gdrive' || target === 'both') {
    if (receipt.destinations.gdrive === 'done') {
      skippedGDrive = true;
    } else {
      if (!deps.gdrive || !deps.fetchPdfBytes) {
        throw new Error('Google Drive filing requires both gdrive client and fetchPdfBytes.');
      }
      if (isPasswordProtected) {
        throw new Error('Password-protected PDFs must be unlocked on your Mac helper first (no server-side qpdf).');
      }
      let bytes: Buffer | null = null;
      try {
        bytes = await deps.fetchPdfBytes(proposal);
        const actualSha256 = hashPdfBytes(bytes);
        if (expectedHash && actualSha256 !== expectedHash) {
          throw new Error('Attachment SHA-256 hash mismatch before Google Drive upload.');
        }
        const uploaded = await deps.gdrive.uploadPdf({
          folderPath: safeFolder,
          fileName,
          bytes,
          sha256: actualSha256,
        });
        receipt = {
          ...receipt,
          target,
          gdrive_file_id: uploaded.fileId,
          gdrive_folder_path: uploaded.folderPath,
          sha256: uploaded.sha256,
          size_bytes: uploaded.sizeBytes,
          filed_at: nowIso(),
          destinations: {
            ...receipt.destinations,
            gdrive: 'done',
          },
          last_error: null,
        };
        const allDone = target === 'gdrive' || receipt.destinations.mac === 'done';
        currentProposal = await deps.store.recordFilingProgress({
          proposalId: proposal.id,
          receipt,
          outcome: allDone ? 'committed' : null,
          auditAction: allDone && target === 'both' ? 'pdf.filed_both' : 'pdf.filed_gdrive',
          auditOutcome: 'committed',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Google Drive upload failed';
        receipt = {
          ...receipt,
          destinations: {
            ...receipt.destinations,
            gdrive: 'failed',
          },
          last_error: message,
        };
        currentProposal = await deps.store.recordFilingProgress({
          proposalId: proposal.id,
          receipt,
          outcome: 'failed',
          auditAction: 'pdf.filing_failed',
          auditOutcome: 'failed',
          reason: 'gdrive_upload_failed',
        });
        throw err;
      } finally {
        wipeBuffer(bytes);
        bytes = null;
      }
    }
  }

  // --- Step 2: Mac destination (when target is 'mac' or 'both') ---
  if (target === 'mac' || target === 'both') {
    if (receipt.destinations.mac === 'done') {
      skippedMac = true;
    } else if (deps.enqueueMacFiling) {
      // Re-check kill switch before dispatching Mac side if GDrive just ran.
      if ((await deps.store.getKillSwitch()).on) {
        receipt = {
          ...receipt,
          destinations: { ...receipt.destinations, mac: 'pending' },
          last_error: 'Kill switch turned ON before Mac dispatch.',
        };
        currentProposal = await deps.store.recordFilingProgress({
          proposalId: proposal.id,
          receipt,
          outcome: null,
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
          ...(macOutcome.macPath ? { mac_path: macOutcome.macPath } : {}),
          ...(macOutcome.status === 'done' && !receipt.filed_at ? { filed_at: nowIso() } : {}),
          destinations: {
            ...receipt.destinations,
            mac: macOutcome.status,
          },
          last_error: null,
        };
        const allDone = macOutcome.status === 'done'
          && (target === 'mac' || receipt.destinations.gdrive === 'done');
        currentProposal = await deps.store.recordFilingProgress({
          proposalId: proposal.id,
          receipt,
          outcome: allDone ? 'committed' : null,
          auditAction: allDone && target === 'both'
            ? 'pdf.filed_both'
            : macOutcome.status === 'done'
              ? 'pdf.filed_mac'
              : 'pdf.filed_gdrive',
          auditOutcome: 'committed',
          reason: macOutcome.status === 'pending' ? 'mac_pending' : null,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Mac filing dispatch failed';
        // Preserve `gdrive: 'done'` and keep `mac: 'pending'` with `outcome: null` so retry skips GDrive!
        receipt = {
          ...receipt,
          destinations: {
            ...receipt.destinations,
            mac: 'pending',
          },
          last_error: message,
        };
        currentProposal = await deps.store.recordFilingProgress({
          proposalId: proposal.id,
          receipt,
          outcome: null,
          auditAction: 'pdf.filing_failed',
          auditOutcome: 'failed',
          reason: 'mac_pending_retry',
        });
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
 * transitioning the single canonical `action_proposals` row to `outcome: 'committed'`
 * once all requested destinations are `'done'`.
 */
export async function recordMacDestinationComplete(
  store: FilingProposalStore,
  proposalId: string,
  macReceipt: { path: string; sha256: string; sizeBytes?: number },
  now: () => Date = () => new Date(),
): Promise<ActionProposal> {
  const proposal = await store.getActionProposal(proposalId);
  if (!proposal || proposal.action_type !== 'pdf.file') {
    throw new Error(`pdf.file action proposal not found: ${proposalId}`);
  }
  assertAllowedFilingPath(macReceipt.path);
  const target = typeof proposal.params.target === 'string'
    ? assertValidTarget(proposal.params.target)
    : 'mac';
  const existing = readExistingReceipt(proposal, target);
  const nextReceipt: UnifiedFilingReceipt = {
    ...existing,
    target,
    mac_path: macReceipt.path,
    sha256: existing.sha256 ?? macReceipt.sha256,
    ...(macReceipt.sizeBytes !== undefined ? { size_bytes: macReceipt.sizeBytes } : {}),
    filed_at: existing.filed_at ?? now().toISOString(),
    destinations: {
      ...existing.destinations,
      mac: 'done',
    },
    last_error: null,
  };
  const allDone = target === 'mac' || nextReceipt.destinations.gdrive === 'done';
  return store.recordFilingProgress({
    proposalId: proposal.id,
    receipt: nextReceipt,
    outcome: allDone ? 'committed' : null,
    auditAction: allDone && target === 'both' ? 'pdf.filed_both' : 'pdf.filed_mac',
    auditOutcome: 'committed',
  });
}
