// GB8 (V2-21, V2-25): Plain-code (<2ms, $0 AI) Personal UPI parser with inline Note + Category.
// Strictly workspace-isolated to Personal (never mixes with Company NetBanking).
import {
  type CanonicalFieldsPatch,
  type ExtractableMessage,
  parseIndianDateToIso,
  parseInrAmount,
} from './types.js';

export const UPI_CATEGORIES = [
  'Food & Dining',
  'Groceries',
  'Transport',
  'Utilities',
  'Health',
  'Shopping',
  'Family',
  'Other',
] as const;

export type UpiCategory = (typeof UPI_CATEGORIES)[number];

export class UpiWorkspaceIsolationError extends Error {
  readonly code = 'workspace_isolation_violation';

  constructor(message: string) {
    super(message);
    this.name = 'UpiWorkspaceIsolationError';
  }
}

export interface PersonalUpiExtraction {
  matched: true;
  workspace: 'Personal';
  direction: 'debit' | 'credit';
  amount_inr: number;
  merchant: string;
  vpa: string | null;
  utr: string | null;
  transaction_date: string | null;
  display_label: string;
  needs_inline_note: true;
  suggested_category: UpiCategory;
  canonical_fields: CanonicalFieldsPatch;
}

const UPI_SIGNAL_RE = /\b(?:upi|vpa|unified\s+payments\s+interface)\b|[a-z0-9._-]{2,64}@[a-z]{2,15}(?![.\w])/i;
const COMPANY_NETBANKING_RE = /\b(?:companybank|corporate\s+netbanking|neft\s+corporate|rtgs\s+corporate|current\s+account\s+transfer)\b/i;
const AMOUNT_RE = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;
const VPA_RE = /\b([a-z0-9._-]{2,64}@(?:upi|okaxis|okicici|okhdfcbank|oksbi|ybl|ibl|axl|paytm|coastalupi))(?![.\w])/i;
const UTR_RE = /\b(?:utr|upi\s*ref(?:erence)?|ref(?:\s*no\.?|\s*id)?)\s*[:#\-]?\s*([A-Z0-9]{8,22})\b/i;
const MERCHANT_RE = /(?:paid\s+to|sent\s+to|transfer\s+to|debited\s+(?:towards|for)|received\s+from|via\s+upi\s+to|to\s+vpa\s+[^\s]+\s*\(?)\s+([A-Z][A-Za-z0-9 &'-]{1,40}?)(?=\s*\(|\s+on\s+\d|\s+via\s+upi|\s+ref|\s*·|\s*[-–]\s*(?:₹|rs|inr)|\n|\.(?:\s|$)|$)/i;
const DATE_RE = /\bon\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4})/i;
const CREDIT_RE = /\b(?:credited|received\s+from|refund\s+from)\b/i;

function suggestCategory(merchant: string): UpiCategory {
  const m = merchant.toLowerCase();
  if (/(?:snack|cafe|coffee|bakery|kitchen|restaurant|bistro|tiffin|diner|canteen)/.test(m)) return 'Food & Dining';
  if (/(?:mart|grocery|supermarket|fresh|dairy|kirana)/.test(m)) return 'Groceries';
  if (/(?:cab|metro|fuel|petrol|auto|ride|transit|rail)/.test(m)) return 'Transport';
  if (/(?:utility|power|electric|water|broadband|fiber|gas|recharge)/.test(m)) return 'Utilities';
  if (/(?:pharmacy|medical|lab|diagnostics|clinic|hospital)/.test(m)) return 'Health';
  return 'Other';
}

/**
 * Enforces strict workspace isolation between Personal UPI and Company NetBanking.
 */
export function assertPersonalUpiWorkspaceIsolation(workspace: string | undefined): void {
  if (workspace && workspace.trim().toLowerCase() !== 'personal') {
    throw new UpiWorkspaceIsolationError(
      `Personal UPI records are strictly isolated to the Personal workspace (received "${workspace}").`,
    );
  }
}

/**
 * Parses a Personal UPI email alert in <2ms with zero AI calls.
 * Returns null if the message belongs to any non-Personal workspace or is not a Personal UPI alert.
 */
export function parsePersonalUpi(msg: ExtractableMessage): PersonalUpiExtraction | null {
  if (msg.workspace && msg.workspace.trim().toLowerCase() !== 'personal') {
    return null;
  }
  const combined = `${msg.subject}\n${msg.body}`;
  if (COMPANY_NETBANKING_RE.test(combined)) return null;
  if (!UPI_SIGNAL_RE.test(combined)) return null;

  const amountRaw = AMOUNT_RE.exec(combined)?.[1];
  const amount = amountRaw ? parseInrAmount(amountRaw) : null;
  if (amount === null) return null;

  const vpa = VPA_RE.exec(combined)?.[1]?.toLowerCase() ?? null;
  const utr = UTR_RE.exec(combined)?.[1] ?? null;
  const direction: 'debit' | 'credit' = CREDIT_RE.test(combined) ? 'credit' : 'debit';

  let merchant = MERCHANT_RE.exec(combined)?.[1]?.trim() ?? '';
  if (!merchant && vpa) {
    merchant = vpa.split('@')[0] ?? 'UPI Merchant';
  }
  if (!merchant) merchant = 'UPI Merchant';

  const dateRaw = DATE_RE.exec(combined)?.[1];
  const transactionDate = dateRaw
    ? parseIndianDateToIso(dateRaw)
    : (msg.received_at ? msg.received_at.slice(0, 10) : null);

  const formattedAmount = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  const displayLabel = `${merchant} · ₹${formattedAmount}`;
  const suggestedCategory = suggestCategory(merchant);

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'upi_transaction',
    source_channel: 'email',
    workspaces: ['Personal'],
    tags: ['money', 'Money & UPI', 'Personal'],
    upi_merchant: merchant,
    upi_amount_inr: amount,
    upi_direction: direction,
    upi_vpa: vpa,
    upi_utr: utr,
    upi_category: suggestedCategory,
    upi_note: null,
    upi_display_label: displayLabel,
    ...(transactionDate ? { source_date: transactionDate } : {}),
  };

  return {
    matched: true,
    workspace: 'Personal',
    direction,
    amount_inr: amount,
    merchant,
    vpa,
    utr,
    transaction_date: transactionDate,
    display_label: displayLabel,
    needs_inline_note: true,
    suggested_category: suggestedCategory,
    canonical_fields: canonicalFields,
  };
}

/**
 * Builds canonical fields patch for saving the owner's inline Personal UPI Note + Category.
 */
export function buildPersonalUpiNotePatch(input: {
  workspace: string;
  note: string;
  category: string;
}): CanonicalFieldsPatch {
  assertPersonalUpiWorkspaceIsolation(input.workspace);
  const cleanNote = input.note.trim();
  const validCategory = (UPI_CATEGORIES as readonly string[]).includes(input.category)
    ? (input.category as UpiCategory)
    : 'Other';
  return {
    workspaces: ['Personal'],
    upi_note: cleanNote,
    upi_category: validCategory,
  };
}
