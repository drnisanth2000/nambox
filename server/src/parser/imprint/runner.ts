// W2-D5: Pure-TypeScript Imprint PDF JSON recipe runner (<1 ms, $0, zero eval/exec).
// Parses pre-extracted PDF page text into canonical `ParsedInvoice` with exact integer paise.
import type { ParsedInvoice, ParsedInvoiceLineItem } from '../../accounting/types.js';
import {
  assertSafeImprintRegex,
  type ImprintFieldRule,
  type ImprintPdfRecipe,
} from './schema.js';

export const MAX_IMPRINT_PAGES = 200;
export const MAX_IMPRINT_TEXT_CHARS = 512_000;
export const MAX_IMPRINT_LINE_ITEMS = 500;

export interface ImprintRunResult {
  matched: boolean;
  invoice: ParsedInvoice | null;
  missing_fields: string[];
  execution_ms: number;
}

const MONTHS: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

/**
 * Exact string-based INR rupees -> integer paise converter.
 * Zero floating-point multiplication (e.g. "19.99" -> 1999, "1,25,000.5" -> 12500050).
 */
export function parseInrToPaise(raw: string): number | null {
  const cleaned = raw
    .replace(/(?:₹|INR|Rs\.?)/gi, '')
    .replace(/,/g, '')
    .trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  const whole = Number(match[2]);
  const fracStr = (match[3] ?? '').padEnd(2, '0');
  const frac = Number(fracStr);
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) return null;
  const total = sign * (whole * 100 + frac);
  return Number.isSafeInteger(total) ? total : null;
}

function formatValidCalendarDate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y
    || dt.getUTCMonth() !== m - 1
    || dt.getUTCDate() !== d
  ) {
    return null;
  }
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Normalizes common Indian invoice date formats into ISO YYYY-MM-DD,
 * rejecting impossible calendar dates (e.g. 2026-02-31).
 */
export function normalizeInvoiceDate(raw: string): string | null {
  const s = raw.trim();
  // YYYY-MM-DD or YYYY/MM/DD
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
  if (iso) {
    return formatValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  // DD-MM-YYYY or DD/MM/YYYY
  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (dmy) {
    return formatValidCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  }
  // DD MMM YYYY (e.g. 14 May 2026)
  const textDate = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{4})$/.exec(s);
  if (textDate) {
    const mStr = MONTHS[textDate[2]!.toLowerCase()];
    if (mStr) {
      return formatValidCalendarDate(Number(textDate[3]), Number(mStr), Number(textDate[1]));
    }
  }
  return null;
}

function extractField(
  rule: ImprintFieldRule | undefined,
  pages: readonly string[],
  combined: string,
): string | null {
  if (!rule) return null;
  const searchSpace =
    rule.page_hint !== undefined && rule.page_hint < pages.length
      ? pages[rule.page_hint]!
      : combined;

  if (rule.mode === 'prefix') {
    const targetLower = rule.pattern.toLowerCase();
    for (const line of searchSpace.split(/\r?\n/)) {
      const idx = line.toLowerCase().indexOf(targetLower);
      if (idx >= 0) {
        const value = line.slice(idx + rule.pattern.length).trim();
        if (value) return value;
      }
    }
    return null;
  }

  const re = assertSafeImprintRegex(rule.pattern, 'field_rule.pattern');
  const m = re.exec(searchSpace);
  if (!m) return null;
  const groupIdx = rule.group ?? 1;
  const captured = m[groupIdx];
  return typeof captured === 'string' && captured.trim() ? captured.trim() : null;
}

function extractLineItems(
  recipe: ImprintPdfRecipe,
  combined: string,
): ParsedInvoiceLineItem[] {
  const rule = recipe.line_items_rule;
  const lower = combined.toLowerCase();
  const startIdx = lower.indexOf(rule.start_anchor.toLowerCase());
  if (startIdx < 0) return [];

  let slice = combined.slice(startIdx + rule.start_anchor.length);
  if (rule.end_anchor) {
    const endIdx = slice.toLowerCase().indexOf(rule.end_anchor.toLowerCase());
    if (endIdx >= 0) {
      slice = slice.slice(0, endIdx);
    }
  }

  // Validate regex safety first, then execute per-line to bound backtracking.
  const rowRe = assertSafeImprintRegex(rule.row_regex, 'line_items_rule.row_regex');
  const cols = rule.columns;
  const items: ParsedInvoiceLineItem[] = [];

  for (const rawLine of slice.split(/\r?\n/)) {
    if (items.length >= MAX_IMPRINT_LINE_ITEMS) break;
    const line = rawLine.trim();
    if (!line) continue;
    const m = rowRe.exec(line);
    if (!m) continue;

    const description = (m[cols.description] ?? '').trim();
    const qtyRaw = (m[cols.quantity] ?? '').replace(/,/g, '').trim();
    const qty = Number(qtyRaw);
    const unitPaise = parseInrToPaise(m[cols.unit_price] ?? '');
    const discountPaise = cols.discount ? (parseInrToPaise(m[cols.discount] ?? '') ?? 0) : 0;
    const lineNetPaise = parseInrToPaise(m[cols.line_net] ?? '');

    if (
      !description
      || !Number.isFinite(qty)
      || qty <= 0
      || unitPaise === null
      || unitPaise < 0
      || discountPaise < 0
      || lineNetPaise === null
      || lineNetPaise < 0
    ) {
      continue;
    }

    const hsn = cols.hsn_sac ? (m[cols.hsn_sac] ?? '').trim() || null : undefined;
    let taxRateBps: number | undefined;
    if (cols.tax_rate && m[cols.tax_rate]) {
      const rateNum = Number(m[cols.tax_rate]!.replace(/%/g, '').trim());
      if (Number.isFinite(rateNum) && rateNum >= 0 && rateNum <= 100) {
        taxRateBps = Math.round(rateNum * 100);
      }
    }

    items.push({
      description,
      ...(hsn !== undefined ? { hsn_sac: hsn } : {}),
      quantity: qty,
      unit_price_paise: unitPaise,
      discount_paise: discountPaise,
      line_net_paise: lineNetPaise,
      ...(taxRateBps !== undefined ? { tax_rate_bps: taxRateBps } : {}),
    });
  }

  return items;
}

/**
 * Checks whether the extracted PDF text matches a recipe's vendor fingerprint.
 */
export function matchesImprintFingerprint(
  recipe: ImprintPdfRecipe,
  pdfPagesText: readonly string[],
): boolean {
  if (pdfPagesText.length === 0 || pdfPagesText.length > MAX_IMPRINT_PAGES) return false;
  const combined = pdfPagesText.join('\n');
  if (combined.length > MAX_IMPRINT_TEXT_CHARS) return false;
  const lower = combined.toLowerCase();

  for (const needle of recipe.vendor_fingerprint.must_contain) {
    if (!lower.includes(needle.toLowerCase())) return false;
  }
  for (const forbidden of recipe.vendor_fingerprint.must_not_contain ?? []) {
    if (lower.includes(forbidden.toLowerCase())) return false;
  }
  if (recipe.vendor_fingerprint.vendor_gstin_pattern) {
    const gstinRe = assertSafeImprintRegex(
      recipe.vendor_fingerprint.vendor_gstin_pattern,
      'vendor_gstin_pattern',
    );
    if (!gstinRe.test(combined)) return false;
  }
  return true;
}

/**
 * Runs a compiled declarative Imprint PDF JSON recipe in pure TypeScript (`<1 ms`, `$0`).
 */
export function runImprintRecipe(
  recipe: ImprintPdfRecipe,
  pdfPagesText: readonly string[],
): ImprintRunResult {
  const started = performance.now();
  if (!matchesImprintFingerprint(recipe, pdfPagesText)) {
    return {
      matched: false,
      invoice: null,
      missing_fields: ['vendor_fingerprint'],
      execution_ms: performance.now() - started,
    };
  }

  const combined = pdfPagesText.join('\n');
  const fx = recipe.field_extractors;
  const missing: string[] = [];

  const invoiceNumber = extractField(fx.invoice_number, pdfPagesText, combined);
  if (!invoiceNumber) missing.push('invoice_number');

  const rawDate = extractField(fx.invoice_date, pdfPagesText, combined);
  const invoiceDate = rawDate ? normalizeInvoiceDate(rawDate) : null;
  if (!invoiceDate) missing.push('invoice_date');

  const rawSubtotal = extractField(fx.subtotal, pdfPagesText, combined);
  const subtotalPaise = rawSubtotal ? parseInrToPaise(rawSubtotal) : null;
  if (subtotalPaise === null || subtotalPaise < 0) missing.push('subtotal');

  const rawTotalTax = extractField(fx.total_tax, pdfPagesText, combined);
  const totalTaxPaise = rawTotalTax ? parseInrToPaise(rawTotalTax) : null;
  if (totalTaxPaise === null || totalTaxPaise < 0) missing.push('total_tax');

  const rawGrandTotal = extractField(fx.grand_total, pdfPagesText, combined);
  const grandTotalPaise = rawGrandTotal ? parseInrToPaise(rawGrandTotal) : null;
  if (grandTotalPaise === null || grandTotalPaise < 0) missing.push('grand_total');

  const lineItems = extractLineItems(recipe, combined);
  if (lineItems.length === 0) missing.push('line_items');

  const cgstRaw = fx.cgst ? extractField(fx.cgst, pdfPagesText, combined) : null;
  const sgstRaw = fx.sgst ? extractField(fx.sgst, pdfPagesText, combined) : null;
  const igstRaw = fx.igst ? extractField(fx.igst, pdfPagesText, combined) : null;
  const cgstPaise = fx.cgst ? (cgstRaw ? parseInrToPaise(cgstRaw) : null) : null;
  const sgstPaise = fx.sgst ? (sgstRaw ? parseInrToPaise(sgstRaw) : null) : null;
  const igstPaise = fx.igst ? (igstRaw ? parseInrToPaise(igstRaw) : null) : null;

  if (fx.cgst && (cgstPaise === null || cgstPaise < 0)) missing.push('cgst');
  if (fx.sgst && (sgstPaise === null || sgstPaise < 0)) missing.push('sgst');
  if (fx.igst && (igstPaise === null || igstPaise < 0)) missing.push('igst');

  if (missing.length > 0) {
    return {
      matched: true,
      invoice: null,
      missing_fields: missing,
      execution_ms: performance.now() - started,
    };
  }

  const buyerGstin = extractField(fx.buyer_gstin, pdfPagesText, combined)?.toUpperCase() ?? null;
  const vendorGstin = extractField(fx.vendor_gstin, pdfPagesText, combined)?.toUpperCase() ?? null;
  const poNumber = extractField(fx.po_number, pdfPagesText, combined) ?? null;

  const invoice: ParsedInvoice = {
    vendor_name: recipe.vendor_fingerprint.vendor_name,
    ...(vendorGstin ? { vendor_gstin: vendorGstin } : {}),
    ...(buyerGstin ? { buyer_gstin: buyerGstin } : {}),
    invoice_number: invoiceNumber!,
    invoice_date: invoiceDate!,
    ...(poNumber ? { po_number: poNumber } : {}),
    currency: 'INR',
    line_items: lineItems,
    subtotal_paise: subtotalPaise!,
    ...(fx.cgst && cgstPaise !== null ? { cgst_paise: cgstPaise } : {}),
    ...(fx.sgst && sgstPaise !== null ? { sgst_paise: sgstPaise } : {}),
    ...(fx.igst && igstPaise !== null ? { igst_paise: igstPaise } : {}),
    total_tax_paise: totalTaxPaise!,
    grand_total_paise: grandTotalPaise!,
  };

  return {
    matched: true,
    invoice,
    missing_fields: [],
    execution_ms: performance.now() - started,
  };
}
