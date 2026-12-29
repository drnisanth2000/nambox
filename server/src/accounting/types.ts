// W2-D2: Provider-agnostic Accounting Connector interface and canonical financial document types.
// All currency values are strictly exact integer paise (INR * 100) — zero floating-point rupees.
// Rule 3: Every accounting write is strictly §11 approval-gated; zero silent writes.
import { ApiError } from '../../../web/src/api/errors.js';

export class AccountingConnectorError extends Error {
  readonly status: 400 | 404 | 409 | 422 | 501;
  readonly code: string;

  constructor(status: 400 | 404 | 409 | 422 | 501, code: string, message: string) {
    super(message);
    this.name = 'AccountingConnectorError';
    this.status = status;
    this.code = code;
  }
}

export const ACCOUNTING_PROVIDERS = ['zoho_books', 'odoo', 'tally_prime'] as const;
export type AccountingProvider = (typeof ACCOUNTING_PROVIDERS)[number];

export interface ParsedInvoiceLineItem {
  description: string;
  hsn_sac?: string | null;
  quantity: number;
  unit_price_paise: number;
  discount_paise: number;
  line_net_paise: number;
  /** Optional GST/tax rate in basis points (e.g. 1800 = 18.00%). */
  tax_rate_bps?: number;
  tax_paise?: number;
}

export interface ParsedInvoice {
  vendor_name: string;
  vendor_gstin?: string | null;
  buyer_name?: string | null;
  buyer_gstin?: string | null;
  invoice_number: string;
  /** ISO 8601 date string (YYYY-MM-DD). */
  invoice_date: string;
  due_date?: string | null;
  po_number?: string | null;
  currency: 'INR';
  line_items: ParsedInvoiceLineItem[];
  subtotal_paise: number;
  cgst_paise?: number;
  sgst_paise?: number;
  igst_paise?: number;
  total_tax_paise: number;
  grand_total_paise: number;
  notes?: string | null;
}

export interface ParsedStatementRow {
  /** ISO 8601 date string (YYYY-MM-DD). */
  date: string;
  description: string;
  reference?: string | null;
  debit_paise: number;
  credit_paise: number;
  balance_paise?: number | null;
}

export interface ParsedStatement {
  bank_name: string;
  /** Masked account suffix only (e.g. XXXX1234); never a raw account number. */
  account_mask?: string | null;
  currency: 'INR';
  period_start: string;
  period_end: string;
  opening_balance_paise: number;
  closing_balance_paise: number;
  total_debit_paise: number;
  total_credit_paise: number;
  row_count: number;
  rows: ParsedStatementRow[];
}

export interface AccountingAccount {
  id: string;
  code: string;
  name: string;
  account_type: 'expense' | 'income' | 'asset' | 'liability' | 'bank';
  currency: 'INR';
}

export interface AccountingContact {
  id: string;
  name: string;
  contact_type: 'vendor' | 'customer';
  gstin?: string | null;
}

export interface AccountingBillPayload {
  provider: AccountingProvider;
  vendor_name: string;
  vendor_gstin?: string | null;
  contact_id?: string | null;
  account_code?: string | null;
  workspace?: string | null;
  invoice_number: string;
  invoice_date: string;
  due_date?: string | null;
  currency: 'INR';
  line_items: ParsedInvoiceLineItem[];
  subtotal_paise: number;
  total_tax_paise: number;
  grand_total_paise: number;
  provider_fields: Record<string, unknown>;
}

export interface AccountingStatementPayload {
  provider: AccountingProvider;
  bank_name: string;
  account_mask?: string | null;
  account_code?: string | null;
  workspace?: string | null;
  currency: 'INR';
  period_start: string;
  period_end: string;
  opening_balance_paise: number;
  closing_balance_paise: number;
  total_debit_paise: number;
  total_credit_paise: number;
  row_count: number;
  rows: ParsedStatementRow[];
  provider_fields: Record<string, unknown>;
}

export interface AccountingRequestContext {
  workspace?: string;
}

export interface ApprovedActionSubmission {
  /** Approved §11 action_proposals.id (required — zero silent writes). */
  approved_action_proposal_id: string;
  /** Canonical deal or record UUID bound to the approved proposal. */
  record_id: string;
  /** Confirmed external accounting reference (e.g. Zoho Books bill/deal ID); required before marking filed. */
  external_filing_ref?: string;
  /** Optional provider-specific payload preview already bound to the approved proposal. */
  payload?: AccountingBillPayload | AccountingStatementPayload;
}

export interface ApprovedActionResult {
  provider: AccountingProvider;
  approved_action_proposal_id: string;
  record_id: string;
  status: 'accepted_for_filing' | 'filed';
  receipt: Record<string, unknown>;
}

export interface AccountingConnectorMetadata {
  provider: AccountingProvider;
  display_name: string;
  status: 'ready' | 'stub';
  supports_approval_flow: boolean;
}

export interface AccountingConnector {
  readonly provider: AccountingProvider;
  readonly displayName: string;
  readonly status: 'ready' | 'stub';
  readonly supportsApprovalFlow: boolean;
  listAccounts(ctx?: AccountingRequestContext): Promise<AccountingAccount[]>;
  listContacts(ctx?: AccountingRequestContext): Promise<AccountingContact[]>;
  buildBillPayload(
    invoice: ParsedInvoice,
    options?: { accountCode?: string; contactId?: string; workspace?: string },
  ): AccountingBillPayload;
  buildStatementPayload(
    statement: ParsedStatement,
    options?: { accountCode?: string; workspace?: string },
  ): AccountingStatementPayload;
  submitApprovedAction(input: ApprovedActionSubmission): Promise<ApprovedActionResult>;
}

export function assertExactPaise(
  value: unknown,
  fieldName: string,
  opts: { allowNegative?: boolean } = {},
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ApiError(
      422,
      'invalid_params',
      `${fieldName} must be an exact integer in paise (no floating-point rupees)`,
    );
  }
  if (!opts.allowNegative && value < 0) {
    throw new ApiError(422, 'invalid_params', `${fieldName} must be a non-negative integer in paise`);
  }
  return value;
}

export function validateParsedInvoicePaise(invoice: ParsedInvoice): void {
  assertExactPaise(invoice.subtotal_paise, 'subtotal_paise');
  assertExactPaise(invoice.total_tax_paise, 'total_tax_paise');
  assertExactPaise(invoice.grand_total_paise, 'grand_total_paise');
  if (invoice.cgst_paise !== undefined) assertExactPaise(invoice.cgst_paise, 'cgst_paise');
  if (invoice.sgst_paise !== undefined) assertExactPaise(invoice.sgst_paise, 'sgst_paise');
  if (invoice.igst_paise !== undefined) assertExactPaise(invoice.igst_paise, 'igst_paise');
  for (let i = 0; i < invoice.line_items.length; i += 1) {
    const line = invoice.line_items[i]!;
    assertExactPaise(line.unit_price_paise, `line_items[${i}].unit_price_paise`);
    assertExactPaise(line.discount_paise, `line_items[${i}].discount_paise`);
    assertExactPaise(line.line_net_paise, `line_items[${i}].line_net_paise`);
    if (line.tax_paise !== undefined) assertExactPaise(line.tax_paise, `line_items[${i}].tax_paise`);
  }
}

export function validateParsedStatementPaise(statement: ParsedStatement): void {
  assertExactPaise(statement.opening_balance_paise, 'opening_balance_paise', { allowNegative: true });
  assertExactPaise(statement.closing_balance_paise, 'closing_balance_paise', { allowNegative: true });
  assertExactPaise(statement.total_debit_paise, 'total_debit_paise');
  assertExactPaise(statement.total_credit_paise, 'total_credit_paise');
  for (let i = 0; i < statement.rows.length; i += 1) {
    const row = statement.rows[i]!;
    assertExactPaise(row.debit_paise, `rows[${i}].debit_paise`);
    assertExactPaise(row.credit_paise, `rows[${i}].credit_paise`);
    if (row.balance_paise !== undefined && row.balance_paise !== null) {
      assertExactPaise(row.balance_paise, `rows[${i}].balance_paise`, { allowNegative: true });
    }
  }
}

export function isAccountingProvider(value: unknown): value is AccountingProvider {
  return typeof value === 'string' && (ACCOUNTING_PROVIDERS as readonly string[]).includes(value);
}
