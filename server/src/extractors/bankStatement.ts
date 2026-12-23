// GB8 (V2-21, V2-25): Plain-code (<2ms, $0 AI) Indian Bank Statement parser
// writing onto canonical records/record_versions (zero duplicate ledger tables).
import {
  type CanonicalFieldsPatch,
  type ExtractableMessage,
  parseIndianDateToIso,
  parseInrAmount,
} from './types.js';

export interface BankStatementExtraction {
  matched: true;
  bank_name: string;
  account_last4: string | null;
  statement_period: string | null;
  statement_date: string | null;
  opening_balance_inr: number | null;
  closing_balance_inr: number | null;
  has_pdf_attachment: boolean;
  workspace: 'Personal' | 'Company';
  canonical_fields: CanonicalFieldsPatch;
}

const STATEMENT_SIGNAL_RE = /\b(?:e-?statement|account\s+statement|monthly\s+statement|bank\s+statement|current\s+account\s+statement|savings\s+account\s+statement)\b/i;
const ACCOUNT_LAST4_RE = /(?:a\/c|acct|account)\s*(?:no\.?|number)?\s*(?:ending(?:\s+with|\s+in)?|xx+|x+|\*+)?\s*[x*]*(\d{4})\b/i;
const PERIOD_RANGE_RE = /(?:period|for\s+the\s+period|from)\s*[:\-]?\s*(\d{1,2}[-/\s][A-Za-z0-9]{2,9}[-/\s]\d{2,4}\s+(?:to|-|–)\s+\d{1,2}[-/\s][A-Za-z0-9]{2,9}[-/\s]\d{2,4})/i;
const PERIOD_MONTH_RE = /(?:statement\s+for|for\s+the\s+month\s+of|month\s+of)\s*[:\-]?\s*([A-Za-z]{3,9}\s+\d{4})/i;
const OPENING_BAL_RE = /opening\s+balance\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;
const CLOSING_BAL_RE = /(?:closing|available|ending)\s+balance\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;
const STATEMENT_DATE_RE = /(?:statement\s+date|generated\s+on|as\s+of|dated)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4})/i;
const BANK_NAME_RE = /\b(CoastalBank|CompanyBank|(?!Your\b|The\b|Dear\b)[A-Z][A-Za-z0-9]+(?:\s+(?!Bank\b)[A-Z][A-Za-z0-9]+)?\s+Bank)\b/;
const CORPORATE_HINT_RE = /\b(?:current\s+account|corporate|companybank|business\s+banking)\b/i;

export function parseBankStatement(msg: ExtractableMessage): BankStatementExtraction | null {
  const combined = `${msg.subject}\n${msg.body}`;
  if (!STATEMENT_SIGNAL_RE.test(combined)) return null;

  const bankMatch = BANK_NAME_RE.exec(combined) ?? BANK_NAME_RE.exec(msg.sender);
  const bankName = bankMatch?.[1]?.trim() ?? 'Bank';

  const accountLast4 = ACCOUNT_LAST4_RE.exec(combined)?.[1] ?? null;
  const periodMatch = PERIOD_RANGE_RE.exec(combined) ?? PERIOD_MONTH_RE.exec(combined);
  const statementPeriod = periodMatch?.[1]?.trim() ?? null;

  const openingRaw = OPENING_BAL_RE.exec(combined)?.[1];
  const closingRaw = CLOSING_BAL_RE.exec(combined)?.[1];
  const openingBalance = openingRaw ? parseInrAmount(openingRaw) : null;
  const closingBalance = closingRaw ? parseInrAmount(closingRaw) : null;

  const dateRaw = STATEMENT_DATE_RE.exec(combined)?.[1];
  const statementDate = dateRaw
    ? parseIndianDateToIso(dateRaw)
    : (msg.received_at ? msg.received_at.slice(0, 10) : null);

  const hasPdf = Boolean(
    msg.attachments?.some((a) =>
      a.name.toLowerCase().endsWith('.pdf') || a.mime_type?.toLowerCase() === 'application/pdf',
    ),
  );

  const explicitWs = msg.workspace?.trim().toLowerCase();
  const workspace: 'Personal' | 'Company' = explicitWs === 'personal'
    ? 'Personal'
    : explicitWs === 'company'
      ? 'Company'
      : CORPORATE_HINT_RE.test(combined)
        ? 'Company'
        : 'Personal';

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'bank_statement',
    source_channel: 'email',
    workspaces: [workspace],
    tags: ['money', 'Bank Statements', workspace],
    bank_name: bankName,
    account_last4: accountLast4,
    statement_period: statementPeriod,
    opening_balance_inr: openingBalance,
    closing_balance_inr: closingBalance,
    has_pdf_attachment: hasPdf,
    ...(statementDate ? { source_date: statementDate } : {}),
  };

  return {
    matched: true,
    bank_name: bankName,
    account_last4: accountLast4,
    statement_period: statementPeriod,
    statement_date: statementDate,
    opening_balance_inr: openingBalance,
    closing_balance_inr: closingBalance,
    has_pdf_attachment: hasPdf,
    workspace,
    canonical_fields: canonicalFields,
  };
}
