// GB8 (V2-21, V2-25): Plain-code (<2ms, $0 AI) Company NetBanking parser.
// Strictly workspace-isolated to Company (never mixes with Personal UPI).
import {
  type CanonicalFieldsPatch,
  type ExtractableMessage,
  parseIndianDateToIso,
  parseInrAmount,
} from './types.js';

export type NetBankingRail = 'NEFT' | 'RTGS' | 'IMPS' | 'NETBANKING';

export class CompanyNetBankingIsolationError extends Error {
  readonly code = 'workspace_isolation_violation';

  constructor(message: string) {
    super(message);
    this.name = 'CompanyNetBankingIsolationError';
  }
}

export interface CompanyNetBankingExtraction {
  matched: true;
  workspace: 'Company';
  bank_name: string;
  rail: NetBankingRail;
  direction: 'debit' | 'credit';
  amount_inr: number;
  account_last4: string | null;
  counterparty: string | null;
  reference_no: string | null;
  transaction_date: string | null;
  canonical_fields: CanonicalFieldsPatch;
}

const SPECIFIC_RAIL_RE = /\b(NEFT|RTGS|IMPS)\b/i;
const GENERIC_RAIL_RE = /\b(NetBanking)\b/i;
const CORPORATE_SIGNAL_RE = /\b(?:companybank|corporate\s+netbanking|current\s+account|corporate\s+banking|company\s+account|vendor\s+payout|neft|rtgs|imps)\b/i;
const PERSONAL_UPI_RE = /\b(?:personal\s+upi|upi[\s/]+(?:imps|debit|credit|payment|transfer|txn|ref|id)|(?:debited|credited|paid|sent|received)\s+(?:via|by|through)\s+upi|vpa)\b|[a-z0-9._-]{2,64}@[a-z]{2,15}(?![.\w])/i;
const AMOUNT_RE = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;
const ACCOUNT_LAST4_RE = /(?:current\s+a\/c|a\/c|acct|account)\s*(?:no\.?|number)?\s*(?:ending(?:\s+with|\s+in)?|xx+|x+|\*+)?\s*[x*]*(\d{4})\b/i;
const REF_RE = /\b(?:utr|ref(?:erence)?(?:\s*no\.?|\s*id)?|txn\s*id)\s*[:#\-]?\s*([A-Z0-9]{6,24})\b/i;
const EXPLICIT_COUNTERPARTY_RE = /(?:beneficiary|counterparty|paid\s+to|transferred\s+to|received\s+from)\s*[:\-]?\s*([A-Z][A-Za-z0-9 &.,'-]{1,48}?)(?=\s*(?:\(|on\s+\d|ref|utr|via|\n|\.(?:\s|$))|$)/i;
const INWARD_FROM_RE = /\bfrom\s*[:\-]?\s*(?!account\b|a\/c\b|current\s+a\/c\b)([A-Z][A-Za-z0-9 &.,'-]{1,48}?)(?=\s*(?:\(|on\s+\d|ref|utr|via|\n|\.(?:\s|$))|$)/i;
const BANK_NAME_RE = /\b(CompanyBank|[A-Z][A-Za-z0-9]+\s+Bank)\b/;
const DATE_RE = /\bon\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4})/i;
const CREDIT_RE = /\b(?:credited|received\s+from|inward\s+(?:neft|rtgs|imps))\b/i;

export function assertCompanyNetBankingIsolation(workspace: string | undefined): void {
  if (workspace && workspace.trim().toLowerCase() !== 'company') {
    throw new CompanyNetBankingIsolationError(
      `Company NetBanking records are strictly isolated to the Company workspace (received "${workspace}").`,
    );
  }
}

/**
 * Parses a Company NetBanking (NEFT/RTGS/IMPS/Corporate) alert in <2ms with zero AI calls.
 * Returns null if the message belongs to any non-Company workspace or is a Personal UPI alert.
 */
export function parseCompanyNetBanking(msg: ExtractableMessage): CompanyNetBankingExtraction | null {
  if (msg.workspace && msg.workspace.trim().toLowerCase() !== 'company') {
    return null;
  }
  const combined = `${msg.subject}\n${msg.body}`;
  if (PERSONAL_UPI_RE.test(combined)) return null;
  if (!CORPORATE_SIGNAL_RE.test(combined)) return null;

  const railMatch = SPECIFIC_RAIL_RE.exec(combined) ?? GENERIC_RAIL_RE.exec(combined);
  if (!railMatch && !/corporate\s+netbanking/i.test(combined)) return null;

  const amountRaw = AMOUNT_RE.exec(combined)?.[1];
  const amount = amountRaw ? parseInrAmount(amountRaw) : null;
  if (amount === null) return null;

  const railUpper = (railMatch?.[1] ?? 'NETBANKING').toUpperCase() as NetBankingRail;
  const direction: 'debit' | 'credit' = CREDIT_RE.test(combined) ? 'credit' : 'debit';
  const bankName = BANK_NAME_RE.exec(combined)?.[1]?.trim() ?? 'CompanyBank';
  const accountLast4 = ACCOUNT_LAST4_RE.exec(combined)?.[1] ?? null;
  const referenceNo = REF_RE.exec(combined)?.[1] ?? null;
  const counterparty = (
    EXPLICIT_COUNTERPARTY_RE.exec(combined)?.[1]
    ?? (direction === 'credit' ? INWARD_FROM_RE.exec(combined)?.[1] : undefined)
  )?.trim() ?? null;
  const dateRaw = DATE_RE.exec(combined)?.[1];
  const transactionDate = dateRaw
    ? parseIndianDateToIso(dateRaw)
    : (msg.received_at ? msg.received_at.slice(0, 10) : null);

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'company_netbanking',
    source_channel: 'email',
    workspaces: ['Company'],
    tags: ['money', 'Bank-and-GST', 'Company'],
    bank_name: bankName,
    netbanking_rail: railUpper,
    netbanking_direction: direction,
    netbanking_amount_inr: amount,
    account_last4: accountLast4,
    counterparty,
    reference_no: referenceNo,
    ...(transactionDate ? { source_date: transactionDate } : {}),
  };

  return {
    matched: true,
    workspace: 'Company',
    bank_name: bankName,
    rail: railUpper,
    direction,
    amount_inr: amount,
    account_last4: accountLast4,
    counterparty,
    reference_no: referenceNo,
    transaction_date: transactionDate,
    canonical_fields: canonicalFields,
  };
}
