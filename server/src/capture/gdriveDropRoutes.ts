// W2-D7: Owner-authenticated HTTP routes for Google Drive Inbox-Drop (24/7):
//   GET  /api/v1/inbox-drop/status
//   POST /api/v1/inbox-drop/sync
//   POST /api/v1/inbox-drop/:recordId/propose-doc
//   POST /api/v1/inbox-drop/exports/:proposalId/execute
// Owner session authentication is enforced by the parent createApiRouter middleware.
import type { Hono } from 'hono';
import { ApiError } from '../../../web/src/api/errors.js';
import { FilingPathError, GDRIVE_REQUIRED_SCOPE, GDriveApiError } from '../filing/index.js';
import {
  type DropDocExportFormat,
  GDriveDropError,
  type GDriveInboxDropService,
} from './gdriveDrop.js';

export interface GDriveDropRouteDeps {
  service?: GDriveInboxDropService;
  saveReadonlySetting?: (allow: boolean) => Promise<{ allow_gdrive_readonly: boolean }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mountGDriveDropRoutes(api: Hono, deps: GDriveDropRouteDeps = {}): void {
  api.get('/inbox-drop/status', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Google Drive Inbox-Drop is not configured on this server' }, 501);
    }
    const status = await deps.service.getStatus();
    c.header('Cache-Control', 'no-store');
    return c.json(status);
  });

  api.put('/inbox-drop/settings', async (c) => {
    if (!deps.saveReadonlySetting) {
      return c.json({ code: 'not_built', message: 'Google Drive Inbox-Drop settings are not configured on this server' }, 501);
    }
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.allow_gdrive_readonly !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'allow_gdrive_readonly must be a boolean');
    }

    let connected = false;
    let hasReadonlyScope = false;
    let scope: string = GDRIVE_REQUIRED_SCOPE;
    if (deps.service) {
      const preStatus = await deps.service.getStatus();
      connected = preStatus.connected;
      hasReadonlyScope = preStatus.has_readonly_scope;
      scope = preStatus.scope;
    }

    const saved = await deps.saveReadonlySetting(obj.allow_gdrive_readonly);
    c.header('Cache-Control', 'no-store');
    return c.json({
      allow_gdrive_readonly: saved.allow_gdrive_readonly,
      has_readonly_scope: hasReadonlyScope,
      scope,
      reconnect_required: connected && saved.allow_gdrive_readonly !== hasReadonlyScope,
    });
  });

  api.post('/inbox-drop/sync', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Google Drive Inbox-Drop is not configured on this server' }, 501);
    }
    let pageSize: number | undefined;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.page_size !== undefined) {
        if (typeof obj.page_size !== 'number' || !Number.isInteger(obj.page_size) || obj.page_size < 1 || obj.page_size > 100) {
          throw new ApiError(422, 'invalid_params', 'page_size must be an integer between 1 and 100');
        }
        pageSize = obj.page_size;
      }
    }

    try {
      const result = await deps.service.syncNow(pageSize !== undefined ? { pageSize } : {});
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (err) {
      if (err instanceof GDriveDropError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      if (err instanceof GDriveApiError) {
        const status = err.status === 401 ? 412 : err.status >= 400 && err.status < 600 ? err.status : 502;
        return c.json({ code: 'gdrive_error', message: err.message }, status as 412 | 502);
      }
      throw err;
    }
  });

  api.post('/inbox-drop/:recordId/propose-doc', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Google Drive Inbox-Drop is not configured on this server' }, 501);
    }
    const recordId = c.req.param('recordId')?.trim() ?? '';
    if (!UUID_RE.test(recordId)) {
      throw new ApiError(422, 'invalid_params', 'recordId must be a valid UUID');
    }

    const headerIdemKey = c.req.header('idempotency-key')?.trim() || undefined;
    if (headerIdemKey && headerIdemKey.length > 180) {
      throw new ApiError(422, 'invalid_params', 'Idempotency-Key must be 180 characters or fewer');
    }

    let format: DropDocExportFormat | undefined;
    let folder: string | undefined;
    let title: string | undefined;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.format !== undefined) {
        if (obj.format !== 'markdown' && obj.format !== 'docx' && obj.format !== 'google_doc') {
          throw new ApiError(422, 'invalid_params', 'format must be markdown, docx, or google_doc');
        }
        format = obj.format;
      }
      if (obj.folder !== undefined) {
        if (typeof obj.folder !== 'string') {
          throw new ApiError(422, 'invalid_params', 'folder must be a string');
        }
        folder = obj.folder;
      }
      if (obj.title !== undefined) {
        if (typeof obj.title !== 'string') {
          throw new ApiError(422, 'invalid_params', 'title must be a string');
        }
        title = obj.title;
      }
    }

    try {
      const result = await deps.service.proposeOcrDocExport(recordId, {
        ...(format !== undefined ? { format } : {}),
        ...(folder !== undefined ? { folder } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(headerIdemKey !== undefined ? { idempotencyKey: headerIdemKey } : {}),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof GDriveDropError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      if (err instanceof FilingPathError) {
        throw new ApiError(422, 'invalid_params', err.message);
      }
      throw err;
    }
  });

  api.post('/inbox-drop/exports/:proposalId/execute', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Google Drive Inbox-Drop is not configured on this server' }, 501);
    }
    const proposalId = c.req.param('proposalId')?.trim() ?? '';
    if (!UUID_RE.test(proposalId)) {
      throw new ApiError(422, 'invalid_params', 'proposalId must be a valid UUID');
    }

    try {
      const result = await deps.service.executeApprovedDocExport(proposalId);
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (err) {
      if (err instanceof GDriveDropError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      if (err instanceof GDriveApiError) {
        const status = err.status === 401 ? 412 : err.status >= 400 && err.status < 600 ? err.status : 502;
        return c.json({ code: 'gdrive_error', message: err.message }, status as 412 | 502);
      }
      if (err instanceof FilingPathError) {
        throw new ApiError(422, 'invalid_params', err.message);
      }
      throw err;
    }
  });
}
