// W2-3 (V2-21 Part 2): HTTP routes mounted under `/api/v1/finance/*`:
//   GET  /api/v1/finance/ca-export?fy=FY2026-27&workspace=...&format=json|zip
//   POST /api/v1/finance/reconcile
// Owner auth (401 fail-closed) and Server-Timing are enforced by createApiRouter middleware.
import type { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { Clock } from '../../../web/src/api/clock.js';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  buildCaExportZip,
  generateCaExportPackFromDb,
  parseIndiaFy,
  validateCaWorkspace,
} from './caExport.js';
import {
  reconcileBankStatementFromDb,
  validateStatementRows,
} from './reconcile.js';

export interface CaFinanceRouteDeps {
  sql?: Sql;
  tenantId?: string;
  clock?: Clock;
}

function sanitizeFilenameSlug(workspace: string): string {
  const slug = workspace
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'workspace';
}

export function mountCaFinanceRoutes(api: Hono, deps: CaFinanceRouteDeps = {}): void {
  api.get('/finance/ca-export', async (c) => {
    if (!deps.sql || !deps.tenantId) {
      return c.json({ code: 'not_built', message: 'CA finance export is not configured on this server' }, 501);
    }

    const rawFy = c.req.query('fy');
    const rawWorkspace = c.req.query('workspace');
    const rawFormat = (c.req.query('format') ?? 'json').trim().toLowerCase();

    if (!rawFy) {
      throw new ApiError(422, 'invalid_params', 'fy query parameter is required (e.g. FY2026-27)');
    }
    if (!rawWorkspace) {
      throw new ApiError(422, 'invalid_params', 'workspace query parameter is required');
    }
    if (rawFormat !== 'json' && rawFormat !== 'zip') {
      throw new ApiError(422, 'invalid_params', 'format must be "json" or "zip"');
    }

    const fyRange = parseIndiaFy(rawFy);
    const workspace = validateCaWorkspace(rawWorkspace);

    const pack = await generateCaExportPackFromDb({
      sql: deps.sql,
      tenantId: deps.tenantId,
      fy: fyRange.label,
      workspace,
      now: deps.clock ? deps.clock.now() : new Date(),
    });

    if (rawFormat === 'zip') {
      const zipBuf = buildCaExportZip(pack);
      const slug = sanitizeFilenameSlug(workspace);
      const filename = `nambox-ca-${fyRange.label}-${slug}.zip`;
      return new Response(new Uint8Array(zipBuf), {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': String(zipBuf.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json({
      manifest: pack.manifest,
      previews: {
        personal_upi: pack.rows.personal_upi.slice(0, 25),
        company_netbanking: pack.rows.company_netbanking.slice(0, 25),
        subscriptions: pack.rows.subscriptions.slice(0, 25),
        accounting_deals: pack.rows.accounting_deals.slice(0, 25),
        file_index: pack.rows.file_index.slice(0, 25),
      },
      files: pack.files,
    });
  });

  api.post('/finance/reconcile', async (c) => {
    if (!deps.sql || !deps.tenantId) {
      return c.json({ code: 'not_built', message: 'Bank reconciliation is not configured on this server' }, 501);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
    }

    const body = raw as Record<string, unknown>;
    if (typeof body.workspace !== 'string') {
      throw new ApiError(422, 'invalid_params', 'workspace is required');
    }
    const workspace = validateCaWorkspace(body.workspace);

    let fyLabel: string | undefined;
    if (body.fy !== undefined && body.fy !== null && body.fy !== '') {
      if (typeof body.fy !== 'string') {
        throw new ApiError(422, 'invalid_params', 'fy must be a string (e.g. FY2026-27)');
      }
      fyLabel = parseIndiaFy(body.fy).label;
    }

    let dateWindowDays: number | undefined;
    if (body.date_window_days !== undefined && body.date_window_days !== null) {
      if (typeof body.date_window_days !== 'number' || !Number.isInteger(body.date_window_days)) {
        throw new ApiError(422, 'invalid_params', 'date_window_days must be an integer');
      }
      dateWindowDays = body.date_window_days;
    }

    let unexplainedThresholdPaise: number | undefined;
    if (body.unexplained_threshold_paise !== undefined && body.unexplained_threshold_paise !== null) {
      if (
        typeof body.unexplained_threshold_paise !== 'number'
        || !Number.isSafeInteger(body.unexplained_threshold_paise)
        || body.unexplained_threshold_paise < 1
      ) {
        throw new ApiError(422, 'invalid_params', 'unexplained_threshold_paise must be a positive integer');
      }
      unexplainedThresholdPaise = body.unexplained_threshold_paise;
    }

    const statementRows = validateStatementRows(body.statement_rows, workspace);

    const result = await reconcileBankStatementFromDb({
      sql: deps.sql,
      tenantId: deps.tenantId,
      workspace,
      ...(fyLabel ? { fy: fyLabel } : {}),
      statementRows,
      ...(dateWindowDays !== undefined ? { dateWindowDays } : {}),
      ...(unexplainedThresholdPaise !== undefined ? { unexplainedThresholdPaise } : {}),
    });

    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json(result);
  });
}
