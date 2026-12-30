// W2-D2: Zoho Books accounting connector wrapping existing `server/src/zoho/` logic.
// Strictly §11 approval-gated (`zoho.file_deal`) — zero silent writes, zero AI calls.
import type { ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import {
  assertApprovedZohoProposal,
  formatPaiseAsInr,
  proposeZohoFiling,
  ZohoDealError,
  type DealRecordView,
  type ZohoApprovalVerifier,
  type ZohoDealStore,
} from '../zoho/deals.js';
import {
  AccountingConnectorError,
  validateParsedInvoicePaise,
  validateParsedStatementPaise,
  type AccountingAccount,
  type AccountingBillPayload,
  type AccountingConnector,
  type AccountingContact,
  type AccountingRequestContext,
  type AccountingStatementPayload,
  type ApprovedActionResult,
  type ApprovedActionSubmission,
  type ParsedInvoice,
  type ParsedStatement,
} from './types.js';

export interface ZohoBooksConnectorOptions {
  store?: ZohoDealStore;
  records?: Pick<NamBoxApi, 'createActionProposal' | 'listActionProposals'>;
  approvalVerifier?: ZohoApprovalVerifier;
  settleApprovedAction?: (proposalId: string, receipt: Record<string, unknown>) => Promise<void>;
  accounts?: readonly AccountingAccount[];
  contacts?: readonly AccountingContact[];
  now?: () => Date;
}

const DEFAULT_ZOHO_ACCOUNTS: readonly AccountingAccount[] = [
  { id: 'zb-acct-purchases', code: '5000', name: 'Cost of Goods Sold', account_type: 'expense', currency: 'INR' },
  { id: 'zb-acct-opex', code: '6000', name: 'General Operating Expenses', account_type: 'expense', currency: 'INR' },
  { id: 'zb-acct-bank', code: '1010', name: 'Company Current Account', account_type: 'bank', currency: 'INR' },
];

export class ZohoBooksConnector implements AccountingConnector {
  readonly provider = 'zoho_books' as const;
  readonly displayName = 'Zoho Books';
  readonly status = 'ready' as const;
  readonly supportsApprovalFlow = true;

  private readonly store: ZohoDealStore | undefined;
  private readonly records: Pick<NamBoxApi, 'createActionProposal' | 'listActionProposals'> | undefined;
  private readonly approvalVerifier: ZohoApprovalVerifier | undefined;
  private readonly settleApprovedAction:
    | ((proposalId: string, receipt: Record<string, unknown>) => Promise<void>)
    | undefined;
  private readonly accounts: readonly AccountingAccount[];
  private readonly contacts: readonly AccountingContact[];
  private readonly now: () => Date;

  constructor(options: ZohoBooksConnectorOptions = {}) {
    this.store = options.store;
    this.records = options.records;
    this.approvalVerifier = options.approvalVerifier ?? (
      options.records
        ? {
            async getActionProposal(proposalId: string) {
              const list = await options.records!.listActionProposals({ include: 'all' });
              const found = list.find((a) => a.id === proposalId);
              return found
                ? {
                    id: found.id,
                    action_type: found.action_type,
                    state: found.state,
                    about_record_id: found.about_record_id,
                    params: found.params,
                    expires_at: found.expires_at,
                  }
                : null;
            },
          }
        : undefined
    );
    this.settleApprovedAction = options.settleApprovedAction;
    this.accounts = options.accounts ?? DEFAULT_ZOHO_ACCOUNTS;
    this.contacts = options.contacts ?? [];
    this.now = options.now ?? (() => new Date());
  }

  async listAccounts(_ctx?: AccountingRequestContext): Promise<AccountingAccount[]> {
    return this.accounts.map((a) => ({ ...a }));
  }

  async listContacts(_ctx?: AccountingRequestContext): Promise<AccountingContact[]> {
    return this.contacts.map((c) => ({ ...c }));
  }

  buildBillPayload(
    invoice: ParsedInvoice,
    options: { accountCode?: string; contactId?: string; workspace?: string } = {},
  ): AccountingBillPayload {
    validateParsedInvoicePaise(invoice);
    return {
      provider: this.provider,
      vendor_name: invoice.vendor_name.trim(),
      vendor_gstin: invoice.vendor_gstin ?? null,
      contact_id: options.contactId ?? null,
      account_code: options.accountCode ?? '5000',
      workspace: options.workspace ?? null,
      invoice_number: invoice.invoice_number.trim(),
      invoice_date: invoice.invoice_date,
      due_date: invoice.due_date ?? null,
      currency: 'INR',
      line_items: invoice.line_items.map((item) => ({ ...item })),
      subtotal_paise: invoice.subtotal_paise,
      total_tax_paise: invoice.total_tax_paise,
      grand_total_paise: invoice.grand_total_paise,
      provider_fields: {
        bill_number: invoice.invoice_number.trim(),
        date: invoice.invoice_date,
        vendor_name: invoice.vendor_name.trim(),
        gst_no: invoice.vendor_gstin ?? undefined,
        formatted_total_inr: formatPaiseAsInr(invoice.grand_total_paise),
        tax_breakdown_paise: {
          cgst_paise: invoice.cgst_paise ?? 0,
          sgst_paise: invoice.sgst_paise ?? 0,
          igst_paise: invoice.igst_paise ?? 0,
          total_tax_paise: invoice.total_tax_paise,
        },
      },
    };
  }

  buildStatementPayload(
    statement: ParsedStatement,
    options: { accountCode?: string; workspace?: string } = {},
  ): AccountingStatementPayload {
    validateParsedStatementPaise(statement);
    return {
      provider: this.provider,
      bank_name: statement.bank_name.trim(),
      account_mask: statement.account_mask ?? null,
      account_code: options.accountCode ?? '1010',
      workspace: options.workspace ?? null,
      currency: 'INR',
      period_start: statement.period_start,
      period_end: statement.period_end,
      opening_balance_paise: statement.opening_balance_paise,
      closing_balance_paise: statement.closing_balance_paise,
      total_debit_paise: statement.total_debit_paise,
      total_credit_paise: statement.total_credit_paise,
      row_count: statement.row_count,
      rows: statement.rows.map((r) => ({ ...r })),
      provider_fields: {
        bank_feed_source: 'nambox_parse_only',
        formatted_opening_inr: formatPaiseAsInr(statement.opening_balance_paise),
        formatted_closing_inr: formatPaiseAsInr(statement.closing_balance_paise),
      },
    };
  }

  /** Creates a pending §11 `zoho.file_deal` action proposal (never writes directly). */
  async proposeDealFiling(params: {
    deal: DealRecordView;
    idempotencyKey?: string;
  }): Promise<ActionProposal> {
    if (!this.records) {
      throw new AccountingConnectorError(501, 'not_built', 'Zoho Books proposal store is not configured');
    }
    return proposeZohoFiling({
      deal: params.deal,
      records: this.records,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    });
  }

  /**
   * Executes an approved §11 `zoho.file_deal` proposal against the canonical deal store.
   * - Fails closed if the proposal is missing, unapproved, expired, or payload-mismatched.
   * - Requires a confirmed `external_filing_ref` (approval alone does not file externally;
   *   zero fabricated local receipts).
   * - Retryable settlement: if `updateDeal` already committed `approved_zoho_filing` for the
   *   exact same `approved_action_proposal_id` and `settleApprovedAction` previously failed,
   *   re-running resumes settlement cleanly without failing the stage guard.
   */
  async submitApprovedAction(input: ApprovedActionSubmission): Promise<ApprovedActionResult> {
    const proposalId = input.approved_action_proposal_id?.trim() ?? '';
    const recordId = input.record_id?.trim() ?? '';
    const externalRef = input.external_filing_ref?.trim() ?? '';
    if (!proposalId || !recordId) {
      throw new AccountingConnectorError(
        409,
        'not_approved',
        'Zoho Books submission requires both approved_action_proposal_id and record_id',
      );
    }
    if (!externalRef || externalRef.length > 120 || /[\u0000-\u001f\u007f]/.test(externalRef)) {
      throw new AccountingConnectorError(
        422,
        'missing_external_filing_ref',
        'Zoho Books filing requires a confirmed external_filing_ref (1-120 printable chars); approval alone does not file externally',
      );
    }
    if (!this.store) {
      throw new AccountingConnectorError(501, 'not_built', 'Zoho Books deal store is not configured');
    }
    const deal = await this.store.getDeal(recordId);
    if (!deal) {
      throw new AccountingConnectorError(404, 'not_found', `Deal record not found: ${recordId}`);
    }

    const isSettlementRetry =
      deal.stage === 'approved_zoho_filing'
      && deal.zoho_filing_proposal_id === proposalId;

    if (deal.stage !== 'cost_receipt' && !isSettlementRetry) {
      throw new AccountingConnectorError(
        409,
        'invalid_stage',
        `Deal must be in "cost_receipt" stage before Zoho Books filing (currently "${deal.stage}")`,
      );
    }

    try {
      const verifiedProposalId = await assertApprovedZohoProposal({
        dealRecordId: deal.record_id,
        expectedDeal: {
          title: deal.title,
          customer_name: deal.customer_name,
          margin: deal.margin,
          invoice_number: deal.invoice_number,
          po_number: deal.po_number,
          phone_context_note: deal.phone_context_note,
        },
        proposalId,
        verifier: this.approvalVerifier,
      });

      const proposalMeta = await this.approvalVerifier?.getActionProposal(verifiedProposalId);
      if (proposalMeta?.expires_at) {
        const expMs = Date.parse(proposalMeta.expires_at);
        if (!Number.isNaN(expMs) && expMs <= this.now().getTime()) {
          throw new AccountingConnectorError(
            409,
            'proposal_expired',
            'The approved Zoho filing proposal has expired; request a fresh approval before filing',
          );
        }
      }

      const confirmedRef = isSettlementRetry && deal.zoho_filing_receipt
        ? deal.zoho_filing_receipt
        : externalRef;
      const filedAt = isSettlementRetry && deal.completed_at
        ? deal.completed_at
        : this.now().toISOString();

      const receipt: Record<string, unknown> = {
        provider: this.provider,
        deal_record_id: deal.record_id,
        approved_action_proposal_id: verifiedProposalId,
        external_filing_ref: confirmedRef,
        filed_at: filedAt,
        net_margin_paise: deal.margin.net_margin_paise,
        currency: 'INR',
      };

      if (!isSettlementRetry) {
        await this.store.updateDeal(deal.record_id, deal.version_id, {
          stage: 'approved_zoho_filing',
          margin: deal.margin,
          invoice_number: deal.invoice_number,
          po_number: deal.po_number,
          phone_context_note: deal.phone_context_note,
          zoho_filing_proposal_id: verifiedProposalId,
          zoho_filing_state: 'approved_filed',
          zoho_filing_receipt: confirmedRef,
          completed_at: filedAt,
          notes: deal.notes,
          action: 'deal.stage_advanced',
          auditDetail: {
            provider: this.provider,
            approved_action_proposal_id: verifiedProposalId,
            external_filing_ref: confirmedRef,
          },
        });
      }

      if (this.settleApprovedAction) {
        await this.settleApprovedAction(verifiedProposalId, receipt);
      }

      return {
        provider: this.provider,
        approved_action_proposal_id: verifiedProposalId,
        record_id: deal.record_id,
        status: 'filed',
        receipt,
      };
    } catch (err) {
      if (err instanceof ZohoDealError) {
        throw new AccountingConnectorError(err.status, err.code, err.message);
      }
      throw err;
    }
  }
}

export function createZohoBooksConnector(options: ZohoBooksConnectorOptions = {}): ZohoBooksConnector {
  return new ZohoBooksConnector(options);
}
