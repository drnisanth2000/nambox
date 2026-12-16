// D4: Server-side coordination for Mac PDF filing receipts.
// - Validates receipt.sha256, receipt.path, and job action_type BEFORE marking succeeded.
// - Checks the tenant kill switch before executing any dependent mail.delete_forever.
// - A delete-the-mail proposal runs ONLY after the Mac helper confirms a hash-verified save.
// - On hash mismatch or filing failure, the mail is kept and the waiting delete never runs.
// - On folder mismatch after unlocking a password PDF, nothing was saved and NamBox creates
//   a fresh pending pdf.file proposal targeting the new folder for owner approval.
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

export interface FinalizeFilingOutcome {
  job: HelperJob;
  deletedMailIds: string[];
  followUpProposal: ActionProposal | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;

function isSafePathUnderFolder(savedPath: string, approvedFolder: string): boolean {
  const normFolder = approvedFolder.replaceAll('\\', '/').trim().replace(/^\/+|\/+$/g, '');
  const normSaved = savedPath.replaceAll('\\', '/').trim().replace(/^\/+/, '');
  if (!normFolder || !normSaved.startsWith(`${normFolder}/`)) return false;
  const segments = normSaved.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) return false;
  }
  return true;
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

  // Verify saved flag, path under approved folder, and SHA-256 hash BEFORE marking succeeded.
  const hashValid = isPasswordProtected
    ? (receipt.unlocked === true && typeof receipt.sha256 === 'string' && SHA256_HEX.test(receipt.sha256))
    : (typeof receipt.sha256 === 'string' && approvedHash.length > 0 && receipt.sha256 === approvedHash);

  const pathValid = typeof receipt.path === 'string' && isSafePathUnderFolder(receipt.path, approvedFolder);

  const verifiedSave = result.ok === true
    && receipt.saved === true
    && pathValid
    && hashValid;

  const job = await devices.reportJobResult(deviceId, claimedJob.id, {
    ok: verifiedSave,
    receipt: receipt as Record<string, unknown>,
    ...(verifiedSave ? {} : { error: result.error ?? 'PDF filing did not produce a verified save' }),
  });

  const deletedMailIds: string[] = [];
  let followUpProposal: ActionProposal | null = null;

  if (verifiedSave) {
    // Respect the tenant kill switch: never run outside mail deletes while kill switch is ON.
    const killSwitch = await records.getKillSwitch();
    if (killSwitch.on) {
      return { job, deletedMailIds, followUpProposal };
    }

    const allActions = await records.listActionProposals({ include: 'all' });
    const waitingDeletes = allActions.filter(
      (a) => a.action_type === 'mail.delete_forever'
        && a.state === 'approved'
        && a.outcome !== 'failed'
        && a.params.after_action_id === job.action_proposal_id,
    );

    const seenDeleteIds = new Set<string>();
    for (const del of waitingDeletes) {
      if (seenDeleteIds.has(del.id)) continue;
      seenDeleteIds.add(del.id);
      const mailId = typeof del.params.mail_id === 'string' ? del.params.mail_id : null;
      if (mailId && opts.executeMailDelete) {
        try {
          await opts.executeMailDelete(mailId, del);
          deletedMailIds.push(mailId);
        } catch {
          // One failed delete must not hide prior completed deletes or crash receipt recording.
        }
      }
    }
    return { job, deletedMailIds, followUpProposal };
  }

  // Folder mismatch after unlocking a password PDF: nothing was saved on the Mac;
  // propose a fresh pdf.file action targeting the new folder for owner approval.
  if (receipt.folder_mismatch === true && typeof receipt.actual_folder === 'string' && receipt.actual_folder.trim()) {
    const orig = job.params;
    const actualFolder = receipt.actual_folder.trim();
    const suggestedName = typeof receipt.suggested_file_name === 'string'
      ? receipt.suggested_file_name
      : null;
    const rationale = suggestedName
      ? `After unlocking on your Mac, this PDF matched folder "${actualFolder}" (suggested name: ${suggestedName}). Approve to file it there.`
      : `After unlocking on your Mac, this PDF matched folder "${actualFolder}". Approve to file it there.`;

    followUpProposal = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: String(orig.mail_id ?? ''),
        attachment_name: String(orig.attachment_name ?? 'document.pdf'),
        attachment_hash: String(orig.attachment_hash ?? ''),
        folder: actualFolder,
        naming: (typeof orig.naming === 'string' ? orig.naming : 'iso_date_content') as 'iso_date_content',
        file_name: null,
        password_protected: true,
      },
      rationale,
      null,
      `d4-repropose-${job.id}`,
    );
  }

  return { job, deletedMailIds, followUpProposal };
}
