// GB10 (V2-27): Isolated Python Zoho parser worker interface/slot.
// Ready for the owner's tested Python Zoho parser drop-in (`NAMBOX_ZOHO_PARSER_CMD`).
// Fails closed cleanly when no parser command is configured; never uses a shell (`shell: false`).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DealStage } from './deals.js';
import { DEAL_STAGES } from './deals.js';

export const DEFAULT_ZOHO_PARSER_TIMEOUT_MS = 10_000;
export const MAX_ZOHO_PARSER_TIMEOUT_MS = 30_000;
export const MAX_ZOHO_PARSER_STDOUT_BYTES = 262_144; // 256 KiB

export interface ZohoParserInput {
  subject: string;
  body: string;
  attachment_name?: string;
}

export interface ZohoParsedDealHint {
  customer_name?: string;
  invoice_number?: string;
  po_number?: string;
  sale_amount_paise?: number;
  vendor_cost_paise?: number;
  gst_fees_paise?: number;
  stage_hint?: DealStage;
}

export type ZohoParserResult =
  | {
      configured: true;
      ok: true;
      deal_hint: ZohoParsedDealHint;
    }
  | {
      configured: boolean;
      ok: false;
      code:
        | 'parser_not_configured'
        | 'parser_invalid_config'
        | 'parser_exec_failed'
        | 'parser_invalid_output';
      message: string;
    };

export interface ZohoParserSlotConfig {
  /** Path to an executable script or Python file (e.g. `zoho-worker/stub_parser.py`). */
  parserCmd?: string;
  /** Python binary to invoke when parserCmd ends in `.py` (defaults to `python3`). */
  pythonBin?: string;
  /** Execution timeout in ms (capped at 30_000 ms). */
  timeoutMs?: number;
}

const UNSAFE_CMD_CHARS = /[;&|`$<>()\r\n\u0000]/;

function parseTimeoutMs(raw: string | number | undefined): number {
  const n = typeof raw === 'number' ? raw : raw ? Number(raw) : DEFAULT_ZOHO_PARSER_TIMEOUT_MS;
  if (!Number.isFinite(n) || n < 500) return DEFAULT_ZOHO_PARSER_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_ZOHO_PARSER_TIMEOUT_MS);
}

export function zohoParserConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ZohoParserSlotConfig {
  const cmd = env.NAMBOX_ZOHO_PARSER_CMD?.trim();
  const timeoutMs = parseTimeoutMs(env.NAMBOX_ZOHO_PARSER_TIMEOUT_MS);
  return {
    ...(cmd ? { parserCmd: cmd } : {}),
    timeoutMs,
  };
}

function validateDealHint(raw: unknown): ZohoParsedDealHint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const hint: ZohoParsedDealHint = {};

  if (typeof o.customer_name === 'string' && o.customer_name.trim()) {
    hint.customer_name = o.customer_name.trim().slice(0, 160);
  }
  if (typeof o.invoice_number === 'string' && o.invoice_number.trim()) {
    hint.invoice_number = o.invoice_number.trim().slice(0, 80);
  }
  if (typeof o.po_number === 'string' && o.po_number.trim()) {
    hint.po_number = o.po_number.trim().slice(0, 80);
  }
  if (typeof o.sale_amount_paise === 'number' && Number.isSafeInteger(o.sale_amount_paise) && o.sale_amount_paise >= 0) {
    hint.sale_amount_paise = o.sale_amount_paise;
  }
  if (typeof o.vendor_cost_paise === 'number' && Number.isSafeInteger(o.vendor_cost_paise) && o.vendor_cost_paise >= 0) {
    hint.vendor_cost_paise = o.vendor_cost_paise;
  }
  if (typeof o.gst_fees_paise === 'number' && Number.isSafeInteger(o.gst_fees_paise) && o.gst_fees_paise >= 0) {
    hint.gst_fees_paise = o.gst_fees_paise;
  }
  if (typeof o.stage_hint === 'string' && DEAL_STAGES.includes(o.stage_hint as DealStage)) {
    hint.stage_hint = o.stage_hint as DealStage;
  }
  return hint;
}

/**
 * Runs the configured isolated Python Zoho parser worker with JSON on stdin and strict JSON on stdout.
 * Fails closed cleanly when `parserCmd` is not configured.
 */
export async function runZohoParserSlot(
  input: ZohoParserInput,
  config: ZohoParserSlotConfig = {},
): Promise<ZohoParserResult> {
  const cmd = config.parserCmd?.trim();
  if (!cmd) {
    return {
      configured: false,
      ok: false,
      code: 'parser_not_configured',
      message: 'Custom Zoho parser worker is not configured (set NAMBOX_ZOHO_PARSER_CMD)',
    };
  }
  if (UNSAFE_CMD_CHARS.test(cmd)) {
    return {
      configured: false,
      ok: false,
      code: 'parser_invalid_config',
      message: 'NAMBOX_ZOHO_PARSER_CMD contains disallowed characters',
    };
  }

  const resolvedPath = resolve(cmd);
  if (!existsSync(resolvedPath)) {
    return {
      configured: false,
      ok: false,
      code: 'parser_invalid_config',
      message: 'Configured Zoho parser script does not exist',
    };
  }

  const isPython = resolvedPath.endsWith('.py');
  const file = isPython ? (config.pythonBin?.trim() || 'python3') : resolvedPath;
  const args = isPython ? [resolvedPath] : [];
  const timeout = parseTimeoutMs(config.timeoutMs);

  const payload = JSON.stringify({
    version: 1,
    subject: input.subject,
    body: input.body,
    ...(input.attachment_name ? { attachment_name: input.attachment_name } : {}),
  });

  return new Promise<ZohoParserResult>((resolvePromise) => {
    const child = execFile(
      file,
      args,
      {
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_ZOHO_PARSER_STDOUT_BYTES,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' },
      },
      (error, stdout) => {
        if (error) {
          resolvePromise({
            configured: true,
            ok: false,
            code: 'parser_exec_failed',
            message: 'Zoho parser worker failed to complete',
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
            resolvePromise({
              configured: true,
              ok: false,
              code: 'parser_invalid_output',
              message: 'Zoho parser worker did not return ok: true',
            });
            return;
          }
          const hint = validateDealHint(parsed.deal_hint);
          if (!hint) {
            resolvePromise({
              configured: true,
              ok: false,
              code: 'parser_invalid_output',
              message: 'Zoho parser worker returned an invalid deal_hint object',
            });
            return;
          }
          resolvePromise({ configured: true, ok: true, deal_hint: hint });
        } catch {
          resolvePromise({
            configured: true,
            ok: false,
            code: 'parser_invalid_output',
            message: 'Zoho parser worker returned malformed JSON',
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
