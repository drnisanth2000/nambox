// D4: Server-side coordination for Mac PDF filing receipts.
// - Validates receipt.sha256, receipt.path (exact folder depth, NFKC/invisible/forbidden checks),
//   and job action_type BEFORE marking succeeded.
// - Checks the tenant kill switch before executing any dependent mail.delete_forever.
// - Surfaces any dependent delete failures in FinalizeFilingOutcome instead of swallowing them.
// - On folder mismatch after unlocking a password PDF, nothing was saved and NamBox creates
//   a fresh pending pdf.file proposal targeting the validated new folder for owner approval.
import type { ActionProposal } from '../../../web/src/api/contract.js';
import type { DevicePairingService, HelperJob } from '../devices/index.js';
import type { ServerApi } from '../records/ServerApi.js';

export interface FilingReceipt {
  saved?: boolean;
  path?: string;
  file_name?: string;
  sha256?: string;
  size_bytes?: number;
  unlocked?: boolean;
  hash_mismatch?: boolean;
  folder_mismatch?: boolean;
  approved_folder?: string;
  actual_folder?: string;
  suggested_file_name?: string;
}

export interface FinalizeFilingOptions {
  devices: DevicePairingService;
  records: ServerApi;
  deviceId: string;
  /** The claimed `pdf.file` helper job being finalized. */
  claimedJob: HelperJob;
  result: { ok: boolean; receipt?: FilingReceipt; error?: string };
  /** Called ONLY when filing succeeded, kill switch is OFF, and owner approved a waiting mail.delete_forever. */
  executeMailDelete?: (mailId: string, deleteProposal: ActionProposal) => Promise<void>;
}

export interface FailedMailDelete {
  proposalId: string;
  mailId: string;
  error: string;
}

export interface FinalizeFilingOutcome {
  job: HelperJob;
  deletedMailIds: string[];
  failedDeletes: FailedMailDelete[];
  followUpProposal: ActionProposal | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;

function normalizeFolderSegments(raw: string): string[] | null {
  if (typeof raw !== 'string' || CONTROL_OR_NULL.test(raw)) return null;
  const cleaned = raw.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (!cleaned || CONTROL_OR_NULL.test(cleaned)) return null;
  const segments = cleaned
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) return null;
  }
  return segments;
}

function isSafePathUnderFolder(savedPath: string, approvedFolder: string): boolean {
  const folderSegs = normalizeFolderSegments(approvedFolder);
  const savedSegs = normalizeFolderSegments(savedPath);
  if (!folderSegs || !savedSegs) return false;
  // Exact depth: saved file must sit directly inside approvedFolder (no nested subdirectory drift).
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

function sanitizeLabel(raw: unknown, maxLen = 160): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(INVISIBLE_FORMAT, '')
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .replace(CONTROL_OR_NULL, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

/**
 * Records a Mac helper's `pdf.file` result, runs any owner-approved dependent mail delete
 * ONLY on verified save (and only while kill switch is OFF), and creates a new pending filing
 * proposal on post-unlock folder mismatch.
 */
export async function finalizeFilingJob(opts: FinalizeFilingOptions): Promise<FinalizeFilingOutcome> {
  const { devices, records, deviceId, claimedJob, result } = opts;
  if (claimedJob.action_type !== 'pdf.file') {
    throw new Error('finalizeFilingJob only handles pdf.file jobs');
  }

  const receipt = result.receipt ?? {};
  const approvedFolder = typeof claimedJob.params.folder === 'string' ? claimedJob.params.folder : '';
  const approvedHash = typeof claimedJob.params.attachment_hash === 'string' ? claimedJob.params.attachment_hash : '';
  const isPasswordProtected = claimedJob.params.password_protected === true;

  // Verify saved flag, exact path under approved folder, and well-formed SHA-256 hash BEFORE marking succeeded.
  const hashValid = isPasswordProtected
    ? (receipt.unlocked === true && typeof receipt.sha256 === 'string' && SHA256_HEX.test(receipt.sha256))
    : (
        typeof receipt.sha256 === 'string'
        && SHA256_HEX.test(receipt.sha256)
        && SHA256_HEX.test(approvedHash)
        && receipt.sha256.toLowerCase() === approvedHash.toLowerCase()
      );

  const pathValid = typeof receipt.path === 'string' && isSafePathUnderFolder(receipt.path, approvedFolder);

  const verifiedSave = result.ok === true
    && receipt.saved === true
    && pathValid
    && hashValid;

  const job = await devices.reportJobResult(deviceId, claimedJob.id, {
    ok: verifiedSave,
    ...(claimedJob.claim_id ? { claim_id: claimedJob.claim_id } : {}),
    receipt: receipt as Record<string, unknown>,
    ...(verifiedSave ? {} : { error: result.error ?? 'PDF filing did not produce a verified save' }),
  });

  const deletedMailIds: string[] = [];
  const failedDeletes: FailedMailDelete[] = [];
  let followUpProposal: ActionProposal | null = null;

  if (verifiedSave) {
    // Respect the tenant kill switch: never run outside mail deletes while kill switch is ON.
    const killSwitch = await records.getKillSwitch();
    if (killSwitch.on) {
      return { job, deletedMailIds, failedDeletes, followUpProposal };
    }

    const allActions = await records.listActionProposals({ include: 'all' });
    const waitingDeletes = allActions.filter(
      (a) => a.action_type === 'mail.delete_forever'
        && a.state === 'approved'
        && a.outcome !== 'failed'
        && a.params.after_action_id === job.action_proposal_id,
    );

    const filedMailId = typeof job.params.mail_id === 'string' ? job.params.mail_id : null;
    const seenDeleteIds = new Set<string>();
    for (const del of waitingDeletes) {
      if (seenDeleteIds.has(del.id)) continue;
      seenDeleteIds.add(del.id);
      if ((await records.getKillSwitch()).on) break;
      const mailId = typeof del.params.mail_id === 'string' ? del.params.mail_id : null;
      if (mailId && filedMailId && mailId === filedMailId && opts.executeMailDelete) {
        try {
          await opts.executeMailDelete(mailId, del);
          deletedMailIds.push(mailId);
        } catch (err) {
          failedDeletes.push({
            proposalId: del.id,
            mailId,
            error: err instanceof Error ? err.message : 'Mail deletion failed',
          });
        }
      }
    }
    return { job, deletedMailIds, failedDeletes, followUpProposal };
  }

  // Folder mismatch after unlocking a password PDF: nothing was saved on the Mac;
  // propose a fresh pdf.file action targeting the validated new folder for owner approval.
  followUpProposal = await maybeProposePasswordPdfMismatch(records, job);

  return { job, deletedMailIds, failedDeletes, followUpProposal };
}

/**
 * If a failed password-protected `pdf.file` job reported `folder_mismatch: true` with a valid
 * `actual_folder` different from the approved folder, creates a fresh pending `pdf.file` proposal
 * (idempotently keyed by `d4-repropose-<job.id>`) for the owner to approve.
 */
export async function maybeProposePasswordPdfMismatch(
  records: Pick<ServerApi, 'createActionProposal'>,
  job: HelperJob,
): Promise<ActionProposal | null> {
  if (job.action_type !== 'pdf.file' || job.state !== 'failed') return null;
  if (job.params.password_protected !== true) return null;
  const receipt = (job.receipt ?? {}) as FilingReceipt;
  if (receipt.folder_mismatch !== true || typeof receipt.actual_folder !== 'string') return null;

  const approvedFolder = typeof job.params.folder === 'string' ? job.params.folder : '';
  const actualSegs = normalizeFolderSegments(receipt.actual_folder);
  const approvedSegs = normalizeFolderSegments(approvedFolder);
  const actualFolder = actualSegs ? actualSegs.join('/') : null;
  const normalizedApproved = approvedSegs ? approvedSegs.join('/') : null;
  const orig = job.params;
  const mailId = typeof orig.mail_id === 'string' && orig.mail_id.trim() ? orig.mail_id : null;
  const attachmentHash = typeof orig.attachment_hash === 'string' && orig.attachment_hash.trim()
    ? orig.attachment_hash
    : null;

  if (!actualFolder || actualFolder === normalizedApproved || !mailId || !attachmentHash) {
    return null;
  }

  const suggestedName = sanitizeLabel(receipt.suggested_file_name);
  const rationale = suggestedName
    ? `After unlocking on your Mac, this PDF matched folder "${actualFolder}" (suggested name: ${suggestedName}). Approve to file it there.`
    : `After unlocking on your Mac, this PDF matched folder "${actualFolder}". Approve to file it there.`;

  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await records.createActionProposal(
        'pdf.file',
        {
          mail_id: mailId,
          attachment_name: sanitizeLabel(orig.attachment_name) ?? 'document.pdf',
          attachment_hash: attachmentHash,
          folder: actualFolder,
          naming: (typeof orig.naming === 'string' ? orig.naming : 'iso_date_content') as 'iso_date_content',
          file_name: null,
          password_protected: true,
        },
        rationale,
        null,
        `d4-repropose-${job.id}`,
      );
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const transient = code === '40001' || code === '40P01';
      if (!transient || attempt >= maxAttempts) throw err;
    }
  }
}
