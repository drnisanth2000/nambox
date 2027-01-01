// V2-28b: HTTP routes for Zero-Knowledge Encrypted Vault under `/api/v1/vault`.
// All routes inherit the API router's fail-closed session auth middleware (401 without session)
// and emit `Cache-Control: no-store` on every response.
// Routes:
//   GET    /api/v1/vault/items
//   POST   /api/v1/vault/items
//   PUT    /api/v1/vault/items/:id
//   DELETE /api/v1/vault/items/:id
//   POST   /api/v1/vault/export
//   POST   /api/v1/vault/import
import type { Context, Hono } from 'hono';
import { RecordConflict } from '../db/records.js';
import { NbVaultCryptoError, NbVaultValidationError } from './nbvault.js';
import {
  VaultConflictError,
  VaultNotFoundError,
  VaultService,
  VaultValidationError,
} from './service.js';

export interface VaultRouteDeps {
  vault?: VaultService;
  onRecordChanged?: (recordId?: string) => void;
}

function setNoStore(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function notBuilt(c: Context) {
  setNoStore(c);
  return c.json({ code: 'not_built', message: 'Vault service is not configured' }, 501);
}

async function readJsonObj(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await c.req.json();
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function handleVaultError(c: Context, err: unknown) {
  setNoStore(c);
  if (err instanceof VaultNotFoundError) {
    return c.json({ code: err.code, message: err.message }, 404);
  }
  if (err instanceof VaultConflictError || err instanceof RecordConflict) {
    return c.json({ code: 'conflict', message: err.message }, 409);
  }
  if (err instanceof VaultValidationError || err instanceof NbVaultValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  if (err instanceof NbVaultCryptoError) {
    return c.json({ code: err.code, message: err.message }, 400);
  }
  throw err;
}

export function mountVaultRoutes(api: Hono, deps: VaultRouteDeps): void {
  api.get('/vault/items', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    try {
      const rawLimit = c.req.query('limit');
      const parsedLimit = rawLimit !== undefined && rawLimit.trim() !== '' ? Number(rawLimit) : undefined;
      const rawOffset = c.req.query('offset');
      const parsedOffset = rawOffset !== undefined && rawOffset.trim() !== '' ? Number(rawOffset) : undefined;
      const page = await deps.vault.list({
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
        ...(parsedOffset !== undefined && Number.isFinite(parsedOffset) ? { offset: parsedOffset } : {}),
      });
      return c.json(page);
    } catch (err) {
      return handleVaultError(c, err);
    }
  });

  api.post('/vault/items', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || null;
    try {
      const { item, created } = await deps.vault.create({
        envelope: body.envelope,
        idempotency_key: idempotencyKey,
      });
      if (created) {
        deps.onRecordChanged?.(item.id);
      }
      return c.json({ item }, created ? 201 : 200);
    } catch (err) {
      return handleVaultError(c, err);
    }
  });

  api.put('/vault/items/:id', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    const id = c.req.param('id');
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const item = await deps.vault.update(id, { envelope: body.envelope });
      deps.onRecordChanged?.(item.id);
      return c.json({ item });
    } catch (err) {
      return handleVaultError(c, err);
    }
  });

  api.delete('/vault/items/:id', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    const id = c.req.param('id');
    try {
      const result = await deps.vault.delete(id);
      deps.onRecordChanged?.(result.id);
      return c.json(result);
    } catch (err) {
      return handleVaultError(c, err);
    }
  });

  api.post('/vault/export', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const exported = await deps.vault.exportBundle(
        typeof body.passphrase === 'string' ? body.passphrase : '',
      );
      return c.json(exported);
    } catch (err) {
      return handleVaultError(c, err);
    }
  });

  api.post('/vault/import', async (c) => {
    setNoStore(c);
    if (!deps.vault) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const imported = await deps.vault.importBundle(
        body.bundle,
        typeof body.passphrase === 'string' ? body.passphrase : '',
      );
      if (imported.imported_count > 0) {
        deps.onRecordChanged?.();
      }
      return c.json(imported);
    } catch (err) {
      return handleVaultError(c, err);
    }
  });
}
