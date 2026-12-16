// D4: Server-side coordination for Mac PDF filing receipts.
// - A delete-the-mail proposal (mail.delete_forever with after_action_id) runs ONLY after
//   the Mac helper confirms a hash-verified save.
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
  jobId: string;
  result: { ok: boolean; receipt?: FilingReceipt; error?: string };
  /** Called ONLY when filing succeeded AND the owner approved a waiting mail.delete_forever proposal. */
  executeMailDelete?: (mailId: string, deleteProposal: ActionProposal) => Promise<void>;
}

export interface FinalizeFilingOutcome {
  job: HelperJob;
  deletedMailIds: string[];
  followUpProposal: ActionProposal | null;
}

/**
 * Records a Mac helper's `pdf.file` result, runs any owner-approved dependent mail delete
 * ONLY on confirmed save, and creates a new pending filing proposal on post-unlock folder mismatch.
 */
export async function finalizeFilingJob(opts: FinalizeFilingOptions): Promise<FinalizeFilingOutcome> {
  const { devices, records, deviceId, jobId, result } = opts;
  const receipt = result.receipt ?? {};

  // Treat a claimed success without a verified saved path + sha256 as a failure (never delete mail!).
  const verifiedSave = result.ok === true
    && receipt.saved === true
    && typeof receipt.path === 'string'
    && receipt.path.length > 0
    && typeof receipt.sha256 === 'string'
    && receipt.sha256.length > 0;

  const job = await devices.reportJobResult(deviceId, jobId, {
    ok: verifiedSave,
    receipt: receipt as Record<string, unknown>,
    ...(verifiedSave ? {} : { error: result.error ?? 'PDF filing did not produce a verified save' }),
  });

  const deletedMailIds: string[] = [];
  let followUpProposal: ActionProposal | null = null;

  if (verifiedSave) {
    // Only run dependent mail.delete_forever proposals that the owner already approved
    // and that explicitly wait on this filing action (`after_action_id === job.action_proposal_id`).
    const allActions = await records.listActionProposals({ include: 'all' });
    const waitingDeletes = allActions.filter(
      (a) => a.action_type === 'mail.delete_forever'
        && a.state === 'approved'
        && a.outcome !== 'failed'
        && a.params.after_action_id === job.action_proposal_id,
    );

    for (const del of waitingDeletes) {
      const mailId = typeof del.params.mail_id === 'string' ? del.params.mail_id : null;
      if (mailId && opts.executeMailDelete) {
        await opts.executeMailDelete(mailId, del);
        deletedMailIds.push(mailId);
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
