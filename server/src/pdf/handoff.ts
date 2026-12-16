// D6: Server-side proposal builder for "Prepare the Zoho import" (agent.handoff)
// on bank statements and invoices. Nothing runs until the owner approves the proposal.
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

/**
 * Creates a pending `agent.handoff` action proposal ("Prepare the Zoho import")
 * linked to an already-filed statement or invoice.
 */
export async function proposeAgentHandoff(opts: ProposeAgentHandoffOptions): Promise<ActionProposal> {
  if (opts.document !== 'bank_statement' && opts.document !== 'invoice') {
    throw new Error('Agent hand-off is only supported for bank statements and invoices');
  }
  const label = opts.document === 'bank_statement' ? 'bank statement' : 'invoice';
  const rationale = `Prepare the Zoho import for ${label} "${opts.fileName}" in the local Agent page.`;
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
