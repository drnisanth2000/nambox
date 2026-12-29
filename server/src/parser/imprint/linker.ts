// W2-D5: Fail-closed Arithmetic Linker for Imprint PDF recipes.
// Enforces 0-paise tolerance across every line item, subtotal, GST breakdown, grand total,
// and exact agreement on invoice_number, invoice_date, and buyer_gstin between the
// Codebook-redacted LLM transcription and pure-TS recipe re-parse of that exact PDF.
import type { ParsedInvoice } from '../../accounting/types.js';

export interface ImprintLinkerResult {
  ok: boolean;
  checks: string[];
  failures: string[];
}

function normId(value: string | null | undefined): string {
  return (value ?? '').trim().toUpperCase();
}

/**
 * Exact integer arithmetic for `(unit_price_paise - discount_paise) * qty == line_net_paise`
 * with 0-paise tolerance. Supports integer quantities directly and up to 3 decimal places
 * via exact BigInt scaling (`qty * 1000`).
 */
function lineNetMatchesExactly(
  unitPricePaise: number,
  discountPaise: number,
  quantity: number,
  expectedNetPaise: number,
): boolean {
  if (
    !Number.isSafeInteger(unitPricePaise)
    || !Number.isSafeInteger(discountPaise)
    || !Number.isSafeInteger(expectedNetPaise)
    || unitPricePaise < 0
    || discountPaise < 0
    || discountPaise > unitPricePaise
    || expectedNetPaise < 0
    || !Number.isFinite(quantity)
    || quantity <= 0
  ) {
    return false;
  }

  const netUnit = BigInt(unitPricePaise - discountPaise);
  if (Number.isSafeInteger(quantity)) {
    return netUnit * BigInt(quantity) === BigInt(expectedNetPaise);
  }

  // Require exact decimal representability at up to 3 fractional digits (zero rounding tolerance).
  const qtyStr = String(quantity);
  const decMatch = /^(\d+)\.(\d{1,3})$/.exec(qtyStr);
  if (!decMatch) return false;
  const qtyMilli = BigInt(decMatch[1]!) * 1000n + BigInt(decMatch[2]!.padEnd(3, '0'));
  const scaled = netUnit * qtyMilli;
  if (scaled % 1000n !== 0n) return false;
  return scaled / 1000n === BigInt(expectedNetPaise);
}

/**
 * Verifies exact integer-paise arithmetic self-consistency on a single ParsedInvoice.
 */
export function verifyImprintArithmetic(invoice: ParsedInvoice): ImprintLinkerResult {
  const checks: string[] = [];
  const failures: string[] = [];

  if (!invoice || typeof invoice !== 'object' || !Array.isArray(invoice.line_items) || invoice.line_items.length === 0) {
    failures.push('line_items_empty');
    return { ok: false, checks, failures };
  }

  let lineSum = 0n;
  for (let i = 0; i < invoice.line_items.length; i += 1) {
    const item = invoice.line_items[i]!;
    if (
      !lineNetMatchesExactly(
        item.unit_price_paise,
        item.discount_paise,
        item.quantity,
        item.line_net_paise,
      )
    ) {
      failures.push(`line_item_${i}_arithmetic_mismatch`);
    } else {
      lineSum += BigInt(item.line_net_paise);
    }
  }
  if (failures.length === 0) {
    checks.push('all_line_items_exact_paise_ok');
  }

  if (!Number.isSafeInteger(invoice.subtotal_paise) || invoice.subtotal_paise < 0) {
    failures.push('invalid_subtotal_paise');
  } else if (lineSum !== BigInt(invoice.subtotal_paise)) {
    failures.push('line_sum_subtotal_mismatch');
  } else {
    checks.push('subtotal_equals_line_sum_ok');
  }

  if (!Number.isSafeInteger(invoice.total_tax_paise) || invoice.total_tax_paise < 0) {
    failures.push('invalid_total_tax_paise');
  }
  if (!Number.isSafeInteger(invoice.grand_total_paise) || invoice.grand_total_paise < 0) {
    failures.push('invalid_grand_total_paise');
  }

  const hasTaxParts =
    invoice.cgst_paise !== undefined
    || invoice.sgst_paise !== undefined
    || invoice.igst_paise !== undefined;
  if (hasTaxParts) {
    const cgst = invoice.cgst_paise ?? 0;
    const sgst = invoice.sgst_paise ?? 0;
    const igst = invoice.igst_paise ?? 0;
    if (
      !Number.isSafeInteger(cgst)
      || !Number.isSafeInteger(sgst)
      || !Number.isSafeInteger(igst)
      || cgst < 0
      || sgst < 0
      || igst < 0
      || BigInt(cgst) + BigInt(sgst) + BigInt(igst) !== BigInt(invoice.total_tax_paise)
    ) {
      failures.push('tax_component_sum_mismatch');
    } else {
      checks.push('tax_components_sum_ok');
    }
  }

  if (
    Number.isSafeInteger(invoice.subtotal_paise)
    && Number.isSafeInteger(invoice.total_tax_paise)
    && Number.isSafeInteger(invoice.grand_total_paise)
  ) {
    if (lineSum + BigInt(invoice.total_tax_paise) !== BigInt(invoice.grand_total_paise)) {
      failures.push('grand_total_arithmetic_mismatch');
    } else {
      checks.push('grand_total_equals_lines_plus_tax_ok');
    }
  }

  return { ok: failures.length === 0, checks, failures };
}

/**
 * Full fail-closed Imprint Linker:
 * 1. Verifies exact integer-paise arithmetic on BOTH the LLM transcription and the pure-TS recipe parse.
 * 2. Verifies exact agreement on `invoice_number`, `invoice_date`, `buyer_gstin`,
 *    `subtotal_paise`, `total_tax_paise`, `grand_total_paise`, and `line_items.length`.
 */
export function verifyImprintArithmeticAndAgreement(
  llmTranscription: ParsedInvoice,
  recipeParse: ParsedInvoice,
): ImprintLinkerResult {
  const checks: string[] = [];
  const failures: string[] = [];

  const llmArith = verifyImprintArithmetic(llmTranscription);
  if (!llmArith.ok) {
    failures.push(...llmArith.failures.map((f) => `llm:${f}`));
  } else {
    checks.push('llm_arithmetic_ok');
  }

  const recipeArith = verifyImprintArithmetic(recipeParse);
  if (!recipeArith.ok) {
    failures.push(...recipeArith.failures.map((f) => `recipe:${f}`));
  } else {
    checks.push('recipe_arithmetic_ok');
  }

  if (normId(llmTranscription.invoice_number) !== normId(recipeParse.invoice_number)) {
    failures.push('invoice_number_mismatch');
  } else if (!normId(recipeParse.invoice_number)) {
    failures.push('invoice_number_missing');
  } else {
    checks.push('invoice_number_agreement_ok');
  }

  if (normId(llmTranscription.invoice_date) !== normId(recipeParse.invoice_date)) {
    failures.push('invoice_date_mismatch');
  } else if (!normId(recipeParse.invoice_date)) {
    failures.push('invoice_date_missing');
  } else {
    checks.push('invoice_date_agreement_ok');
  }

  const llmBuyerGstin = normId(llmTranscription.buyer_gstin);
  const recipeBuyerGstin = normId(recipeParse.buyer_gstin);
  if (llmBuyerGstin !== recipeBuyerGstin) {
    failures.push('buyer_gstin_mismatch');
  } else {
    checks.push('buyer_gstin_agreement_ok');
  }

  if (llmTranscription.subtotal_paise !== recipeParse.subtotal_paise) {
    failures.push('subtotal_agreement_mismatch');
  }
  if (llmTranscription.total_tax_paise !== recipeParse.total_tax_paise) {
    failures.push('total_tax_agreement_mismatch');
  }
  if (llmTranscription.grand_total_paise !== recipeParse.grand_total_paise) {
    failures.push('grand_total_agreement_mismatch');
  } else {
    checks.push('grand_total_agreement_ok');
  }

  const llmCount = Array.isArray(llmTranscription?.line_items) ? llmTranscription.line_items.length : -1;
  const recipeCount = Array.isArray(recipeParse?.line_items) ? recipeParse.line_items.length : -1;
  if (llmCount < 0 || recipeCount < 0 || llmCount !== recipeCount) {
    failures.push('line_item_count_mismatch');
  } else {
    checks.push('line_item_count_agreement_ok');
    const normDesc = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
    let allItemsMatch = true;
    for (let i = 0; i < llmCount; i += 1) {
      const a = llmTranscription.line_items[i]!;
      const b = recipeParse.line_items[i]!;
      if (
        normDesc(a.description) !== normDesc(b.description)
        || a.quantity !== b.quantity
        || a.unit_price_paise !== b.unit_price_paise
        || a.discount_paise !== b.discount_paise
        || a.line_net_paise !== b.line_net_paise
      ) {
        failures.push(`line_item_${i}_agreement_mismatch`);
        allItemsMatch = false;
      }
    }
    if (allItemsMatch) {
      checks.push('line_items_fields_agreement_ok');
    }
  }

  return { ok: failures.length === 0, checks, failures };
}
