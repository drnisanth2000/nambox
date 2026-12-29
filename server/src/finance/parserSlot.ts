// W2-D1 / W2-D2: Vendor-neutral, parse-only Finance Parser worker slot (JSON v2 contract).
// - Re-exports all v1 Zoho parser slot symbols so `zoho-worker/` stays 100% backward-compatible.
// - Never imports Zoho/Odoo/Tally write clients and never accesses the network.
// - Never logs `pdf_pages_text` or any raw document bytes; uses static error strings only.
// - Validates stdout strictly via Zod with exact integer paise for all currency fields.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ParsedInvoice, ParsedStatement } from '../accounting/types.js';
export {
  DEFAULT_ZOHO_PARSER_TIMEOUT_MS,
  MAX_ZOHO_PARSER_STDOUT_BYTES,
  MAX_ZOHO_PARSER_TIMEOUT_MS,
  runZohoParserSlot,
  zohoParserConfigFromEnv,
  type ZohoParsedDealHint,
  type ZohoParserInput,
  type ZohoParserResult,
  type ZohoParserSlotConfig,
} from '../zoho/parserSlot.js';

export const DEFAULT_FINANCE_PARSER_TIMEOUT_MS = 10_000;
export const MAX_FINANCE_PARSER_TIMEOUT_MS = 30_000;
export const MAX_FINANCE_PARSER_STDOUT_BYTES = 524_288; // 512 KiB
export const MAX_FINANCE_PARSER_PDF_PAGES = 200;
export const MAX_FINANCE_PARSER_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB

const UNSAFE_CMD_CHARS = /[;&|`$<>()\r\n\u0000]/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoCalendarDate(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const IsoCalendarDateSchema = z.string().refine(isValidIsoCalendarDate, {
  message: 'Date must be a valid calendar date in YYYY-MM-DD format',
});

const NonNegativePaiseSchema = z.number().int().min(0).refine(Number.isSafeInteger, {
  message: 'Amount must be a safe non-negative integer in paise',
});

const SignedPaiseSchema = z.number().int().refine(Number.isSafeInteger, {
  message: 'Amount must be a safe integer in paise',
});

export const ParsedInvoiceLineItemSchema = z.object({
  description: z.string().min(1).max(300),
  hsn_sac: z.string().max(32).nullable().optional(),
  quantity: z.number().positive().finite(),
  unit_price_paise: NonNegativePaiseSchema,
  discount_paise: NonNegativePaiseSchema.default(0),
  line_net_paise: NonNegativePaiseSchema,
  tax_rate_bps: z.number().int().min(0).max(10_000).optional(),
  tax_paise: NonNegativePaiseSchema.optional(),
});

export const ParsedInvoiceSchema = z.object({
  vendor_name: z.string().min(1).max(160),
  vendor_gstin: z.string().max(32).nullable().optional(),
  buyer_name: z.string().max(160).nullable().optional(),
  buyer_gstin: z.string().max(32).nullable().optional(),
  invoice_number: z.string().min(1).max(80),
  invoice_date: IsoCalendarDateSchema,
  due_date: IsoCalendarDateSchema.nullable().optional(),
  po_number: z.string().max(80).nullable().optional(),
  currency: z.literal('INR'),
  line_items: z.array(ParsedInvoiceLineItemSchema).max(500),
  subtotal_paise: NonNegativePaiseSchema,
  cgst_paise: NonNegativePaiseSchema.optional(),
  sgst_paise: NonNegativePaiseSchema.optional(),
  igst_paise: NonNegativePaiseSchema.optional(),
  total_tax_paise: NonNegativePaiseSchema,
  grand_total_paise: NonNegativePaiseSchema,
  notes: z.string().max(1000).nullable().optional(),
});

export const ParsedStatementRowSchema = z.object({
  date: IsoCalendarDateSchema,
  description: z.string().min(1).max(400),
  reference: z.string().max(120).nullable().optional(),
  debit_paise: NonNegativePaiseSchema,
  credit_paise: NonNegativePaiseSchema,
  balance_paise: SignedPaiseSchema.nullable().optional(),
});

export const ParsedStatementSchema = z.object({
  bank_name: z.string().min(1).max(160),
  account_mask: z.string().max(32).nullable().optional(),
  currency: z.literal('INR'),
  period_start: IsoCalendarDateSchema,
  period_end: IsoCalendarDateSchema,
  opening_balance_paise: SignedPaiseSchema,
  closing_balance_paise: SignedPaiseSchema,
  total_debit_paise: NonNegativePaiseSchema,
  total_credit_paise: NonNegativePaiseSchema,
  row_count: z.number().int().min(0).max(5000),
  rows: z.array(ParsedStatementRowSchema).max(5000),
});

export const FinanceParserOutputV2Schema = z.object({
  ok: z.literal(true),
  doc_type: z.enum(['invoice', 'bank_statement', 'unknown']),
  reconciliation: z.object({
    passed: z.boolean(),
    checks: z.array(z.string().max(240)).max(64),
  }),
  invoice_hint: ParsedInvoiceSchema.optional(),
  statement_hint: ParsedStatementSchema.optional(),
});

export type FinanceParserOutputV2 = z.infer<typeof FinanceParserOutputV2Schema>;

export interface FinanceParserInputV2 {
  subject: string;
  body: string;
  attachment_name?: string;
  /** Pre-extracted PDF page text (in-memory only; NEVER logged). */
  pdf_pages_text?: string[];
}

export interface FinanceParserSlotConfig {
  /** Path to an executable script or Python file (e.g. `finance-worker/stub_parser.py`). */
  parserCmd?: string;
  /** Python binary to invoke when parserCmd ends in `.py` (defaults to `python3`). */
  pythonBin?: string;
  /** Execution timeout in ms (capped at 30_000 ms). */
  timeoutMs?: number;
}

export type FinanceParserResultV2 =
  | {
      configured: true;
      ok: true;
      doc_type: 'invoice' | 'bank_statement' | 'unknown';
      reconciliation: { passed: boolean; checks: string[] };
      invoice_hint?: ParsedInvoice;
      statement_hint?: ParsedStatement;
    }
  | {
      configured: boolean;
      ok: false;
      code:
        | 'parser_not_configured'
        | 'parser_invalid_config'
        | 'parser_input_too_large'
        | 'parser_exec_failed'
        | 'parser_invalid_output';
      message: string;
    };

function parseTimeoutMs(raw: string | number | undefined): number {
  const n = typeof raw === 'number' ? raw : raw ? Number(raw) : DEFAULT_FINANCE_PARSER_TIMEOUT_MS;
  if (!Number.isFinite(n) || n < 500) return DEFAULT_FINANCE_PARSER_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_FINANCE_PARSER_TIMEOUT_MS);
}

export function financeParserConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): FinanceParserSlotConfig {
  // Do NOT fall back to v1 NAMBOX_ZOHO_PARSER_CMD (v1 workers emit {deal_hint} and fail v2 schema).
  const cmd = env.NAMBOX_FINANCE_PARSER_CMD?.trim();
  const rawTimeout =
    env.NAMBOX_FINANCE_PARSER_TIMEOUT_MS?.trim()
    || env.NAMBOX_ZOHO_PARSER_TIMEOUT_MS?.trim()
    || undefined;
  const timeoutMs = parseTimeoutMs(rawTimeout);
  return {
    ...(cmd ? { parserCmd: cmd } : {}),
    timeoutMs,
  };
}

/**
 * Runs the configured isolated parse-only Finance parser worker using JSON v2 on stdin/stdout.
 * - Fails closed when unconfigured or when output violates Zod exact-integer-paise schema.
 * - Never uses a shell (`shell: false`), never logs `pdf_pages_text` or document content.
 */
export async function runFinanceParserSlot(
  input: FinanceParserInputV2,
  config: FinanceParserSlotConfig = {},
): Promise<FinanceParserResultV2> {
  const cmd = config.parserCmd?.trim();
  if (!cmd) {
    return {
      configured: false,
      ok: false,
      code: 'parser_not_configured',
      message: 'Finance parser worker is not configured (set NAMBOX_FINANCE_PARSER_CMD)',
    };
  }
  if (UNSAFE_CMD_CHARS.test(cmd)) {
    return {
      configured: false,
      ok: false,
      code: 'parser_invalid_config',
      message: 'NAMBOX_FINANCE_PARSER_CMD contains disallowed characters',
    };
  }

  const resolvedPath = resolve(cmd);
  if (!existsSync(resolvedPath)) {
    return {
      configured: false,
      ok: false,
      code: 'parser_invalid_config',
      message: 'Configured finance parser script does not exist',
    };
  }

  if (input.pdf_pages_text && input.pdf_pages_text.length > MAX_FINANCE_PARSER_PDF_PAGES) {
    return {
      configured: true,
      ok: false,
      code: 'parser_input_too_large',
      message: `PDF exceeds maximum page limit (${MAX_FINANCE_PARSER_PDF_PAGES})`,
    };
  }

  const payloadObj: Record<string, unknown> = {
    version: 2,
    subject: input.subject,
    body: input.body,
    ...(input.attachment_name ? { attachment_name: input.attachment_name } : {}),
    ...(input.pdf_pages_text ? { pdf_pages_text: input.pdf_pages_text } : {}),
  };
  const payload = JSON.stringify(payloadObj);
  if (Buffer.byteLength(payload, 'utf8') > MAX_FINANCE_PARSER_TEXT_BYTES) {
    return {
      configured: true,
      ok: false,
      code: 'parser_input_too_large',
      message: 'Finance parser input exceeds maximum payload size',
    };
  }

  const isPython = resolvedPath.endsWith('.py');
  const file = isPython ? (config.pythonBin?.trim() || 'python3') : resolvedPath;
  const args = isPython ? [resolvedPath] : [];
  const timeout = parseTimeoutMs(config.timeoutMs);

  return new Promise<FinanceParserResultV2>((resolvePromise) => {
    const child = execFile(
      file,
      args,
      {
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_FINANCE_PARSER_STDOUT_BYTES,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' },
      },
      (error, stdout) => {
        if (error) {
          resolvePromise({
            configured: true,
            ok: false,
            code: 'parser_exec_failed',
            message: 'Finance parser worker failed to complete',
          });
          return;
        }
        try {
          const parsedRaw: unknown = JSON.parse(stdout);
          const validated = FinanceParserOutputV2Schema.safeParse(parsedRaw);
          if (!validated.success) {
            resolvePromise({
              configured: true,
              ok: false,
              code: 'parser_invalid_output',
              message: 'Finance parser worker returned an invalid JSON v2 payload',
            });
            return;
          }
          const data = validated.data;
          resolvePromise({
            configured: true,
            ok: true,
            doc_type: data.doc_type,
            reconciliation: data.reconciliation,
            ...(data.invoice_hint !== undefined ? { invoice_hint: data.invoice_hint as ParsedInvoice } : {}),
            ...(data.statement_hint !== undefined
              ? { statement_hint: data.statement_hint as ParsedStatement }
              : {}),
          });
        } catch {
          resolvePromise({
            configured: true,
            ok: false,
            code: 'parser_invalid_output',
            message: 'Finance parser worker returned malformed JSON',
          });
        }
      },
    );

    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(payload, 'utf8');
    }
  });
}
