// W2-D2: Tally Prime accounting connector contract stub.
// Exposes pure payload preview builders while returning 501 `not_built` for live list/write calls.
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

export class TallyPrimeConnector implements AccountingConnector {
  readonly provider = 'tally_prime' as const;
  readonly displayName = 'Tally Prime';
  readonly status = 'stub' as const;
  readonly supportsApprovalFlow = true;

  async listAccounts(_ctx?: AccountingRequestContext): Promise<AccountingAccount[]> {
    throw new AccountingConnectorError(501, 'not_built', 'Tally Prime connector is not built yet');
  }

  async listContacts(_ctx?: AccountingRequestContext): Promise<AccountingContact[]> {
    throw new AccountingConnectorError(501, 'not_built', 'Tally Prime connector is not built yet');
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
      account_code: options.accountCode ?? null,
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
        voucher_type: 'Purchase',
        supplier_invoice_no: invoice.invoice_number.trim(),
        voucher_date: invoice.invoice_date,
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
      account_code: options.accountCode ?? null,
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
        reconciliation_format: 'tally_bank_reco',
        period_start: statement.period_start,
        period_end: statement.period_end,
      },
    };
  }

  async submitApprovedAction(_input: ApprovedActionSubmission): Promise<ApprovedActionResult> {
    throw new AccountingConnectorError(501, 'not_built', 'Tally Prime submission is not built yet');
  }
}

export function createTallyPrimeConnector(): TallyPrimeConnector {
  return new TallyPrimeConnector();
}
