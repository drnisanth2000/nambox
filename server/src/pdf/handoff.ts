// D6: Server-side proposal builder for "Prepare the Zoho import" (agent.handoff)
// on bank statements and invoices. Verifies the referenced filing action exists and
// is an approved `pdf.file` action, sanitizes the file name, and creates a pending
// proposal requiring owner approval.
import type { ActionProposal } from '../../../web/src/api/contract.js';
import type { ServerApi } from '../records/ServerApi.js';

export type HandoffDocumentKind = 'bank_statement' | 'invoice';

export interface ProposeAgentHandoffOptions {
  records: ServerApi;
  filedActionId: string;
  document: HandoffDocumentKind;
  fileName: string;
  idempotencyKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;

/**
 * Creates a pending `agent.handoff` action proposal ("Prepare the Zoho import")
 * linked to an existing, approved `pdf.file` action for a statement or invoice.
 */
export async function proposeAgentHandoff(opts: ProposeAgentHandoffOptions): Promise<ActionProposal> {
  if (opts.document !== 'bank_statement' && opts.document !== 'invoice') {
    throw new Error('Agent hand-off is only supported for bank statements and invoices');
  }
  if (typeof opts.filedActionId !== 'string' || !UUID.test(opts.filedActionId)) {
    throw new Error('Agent hand-off requires a valid filedActionId');
  }
  if (
    typeof opts.fileName !== 'string'
    || !opts.fileName.trim()
    || CONTROL_OR_NULL.test(opts.fileName)
    || opts.fileName.includes('/')
    || opts.fileName.includes('\\')
  ) {
    throw new Error('Agent hand-off requires a safe plain fileName');
  }

  const allActions = await opts.records.listActionProposals({ include: 'all' });
  const filed = allActions.find((a) => a.id === opts.filedActionId);
  if (!filed || filed.action_type !== 'pdf.file' || filed.state !== 'approved' || filed.outcome === 'failed') {
    throw new Error('Agent hand-off requires an existing approved pdf.file action');
  }
  const filedFileName = typeof filed.params.file_name === 'string' && filed.params.file_name.trim().length > 0
    ? filed.params.file_name.trim()
    : null;
  const trimmedInputName = opts.fileName.trim();
  if (filedFileName && filedFileName !== trimmedInputName) {
    throw new Error('Agent hand-off fileName does not match the referenced pdf.file proposal');
  }

  const label = opts.document === 'bank_statement' ? 'bank statement' : 'invoice';
  const safeFileName = (filedFileName ?? trimmedInputName).slice(0, 160);
  const rationale = `Prepare the Zoho import for ${label} "${safeFileName}" in the local Agent page.`;
  return opts.records.createActionProposal(
    'agent.handoff',
    {
      filed_action_id: opts.filedActionId,
      document: opts.document,
    },
    rationale,
    null,
    opts.idempotencyKey,
  );
}
