// GB10 (V2-37): HTTP routes for Quick Capture (`POST /api/v1/capture`) and
// owner-only scoped token management (`GET/POST /api/v1/capture/tokens`, `DELETE /api/v1/capture/tokens/:id`).
import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { ApiError } from '../../../web/src/api/errors.js';
import { readBearerToken } from '../devices/index.js';
import { SlidingWindowRateLimiter } from './rateLimit.js';
import {
  type CapturePersistence,
  createMemoryCapturePersistence,
  MAX_CAPTURE_BODY_BYTES,
  validateCaptureInput,
} from './service.js';
import {
  CaptureAuthError,
  CaptureTokenService,
  MemoryCaptureTokenStore,
} from './tokens.js';

export const MAX_CAPTURE_IDEMPOTENCY_KEY_CHARS = 192; // 'capture:' (8) + 192 === 200 DB column limit

export interface CaptureRouteDeps {
  tokens?: CaptureTokenService;
  persistence?: CapturePersistence;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => Date;
  /** Called after a canonical capture record is written so SSE clients refresh Inbox. */
  onRecordChanged?: (recordId: string) => void;
  /**
   * True when session authentication is active on the parent router.
   * Ensures requests without an Authorization header cannot bypass session auth.
   */
  hasSessionAuth?: boolean;
  /** Returns whether the current request was authenticated via an owner session cookie. */
  isOwnerSession?: (req: Request) => boolean;
}

export function mountCaptureRoutes(api: Hono, deps: CaptureRouteDeps = {}): {
  tokens: CaptureTokenService;
  rateLimiter: SlidingWindowRateLimiter;
} {
  const now = deps.now ?? (() => new Date());
  const tokens = deps.tokens ?? new CaptureTokenService({
    store: new MemoryCaptureTokenStore(),
    now,
  });
  const persistence = deps.persistence ?? createMemoryCapturePersistence();
  const rateLimiter = deps.rateLimiter ?? new SlidingWindowRateLimiter({
    now: () => now().getTime(),
  });
  // Separate pre-auth limiter so a flood of fake Bearer tokens hits 429 before touching SecretStore.
  const preAuthLimiter = new SlidingWindowRateLimiter({
    maxRequests: 60,
    windowMs: 60_000,
    now: () => now().getTime(),
  });

  const requireOwnerOnly = (authHeader: string | undefined, req: Request) => {
    if (authHeader && authHeader.trim().length > 0) {
      throw new CaptureAuthError(
        403,
        'forbidden',
        'Capture bearer tokens cannot manage tokens; sign in as the owner',
      );
    }
    // Fail closed (Qodo #07): owner session must be explicitly verified.
    if (!deps.isOwnerSession || !deps.isOwnerSession(req)) {
      throw new CaptureAuthError(401, 'unauthenticated', 'Sign in with your passkey to manage capture tokens');
    }
  };

  api.post('/capture', async (c) => {
    // 1. Authenticate BEFORE reading body or mutating anything:
    //    If Authorization header is present -> scoped capture bearer token ONLY (never fall back to cookie).
    //    Otherwise -> owner session (enforced by parent auth middleware + isOwnerSession check).
    const authHeader = c.req.header('authorization');
    let authKind: 'bearer' | 'session';
    let tokenId: string | null = null;
    let rateKey: string;

    if (authHeader !== undefined) {
      // Qodo #10 + CR: rate-limit pre-auth bearer attempts by BOTH shared client/global bucket
      // and per-header hash BEFORE decrypting/loading SecretStore, so rotating random tokens
      // cannot bypass pre-auth protection.
      const rawIp = c.req.header('cf-connecting-ip')
        ?? c.req.header('x-forwarded-for')?.split(',', 1)[0]?.trim()
        ?? 'global';
      const sharedPreKey = `preauth:ip:${rawIp.slice(0, 64)}`;
      const sharedVerdict = preAuthLimiter.check(sharedPreKey);
      const headerPreKey = `preauth:hdr:${createHash('sha256').update(authHeader, 'utf8').digest('hex').slice(0, 16)}`;
      const headerVerdict = sharedVerdict.allowed ? preAuthLimiter.check(headerPreKey) : sharedVerdict;
      const preVerdict = !sharedVerdict.allowed ? sharedVerdict : headerVerdict;
      if (!preVerdict.allowed) {
        c.header('Retry-After', String(preVerdict.retry_after_seconds));
        return c.json(
          {
            code: 'rate_limited',
            message: 'Too many authentication attempts; try again shortly',
            retry_after_seconds: preVerdict.retry_after_seconds,
            reset_at: preVerdict.reset_at,
          },
          429,
        );
      }
      const bearer = readBearerToken(authHeader);
      const verified = await tokens.verify(bearer);
      if (!verified) {
        // v3 Hygiene: NEVER clear shared server caches on invalid/unknown bearer tokens!
        return c.json(
          { code: 'unauthenticated', message: 'Invalid, expired, or revoked capture token' },
          401,
        );
      }
      authKind = 'bearer';
      tokenId = verified.id;
      rateKey = `token:${verified.id}`;
    } else {
      if (deps.hasSessionAuth && (!deps.isOwnerSession || !deps.isOwnerSession(c.req.raw))) {
        return c.json(
          { code: 'unauthenticated', message: 'Sign in or provide a scoped capture bearer token' },
          401,
        );
      }
      authKind = 'session';
      rateKey = 'owner-session';
    }

    // 2. Per-token sliding-window rate limit (429 with Retry-After)
    const verdict = rateLimiter.check(rateKey);
    c.header('X-RateLimit-Limit', String(verdict.limit));
    c.header('X-RateLimit-Remaining', String(verdict.remaining));
    if (!verdict.allowed) {
      c.header('Retry-After', String(verdict.retry_after_seconds));
      return c.json(
        {
          code: 'rate_limited',
          message: 'Too many capture requests; try again shortly',
          retry_after_seconds: verdict.retry_after_seconds,
          reset_at: verdict.reset_at,
        },
        429,
      );
    }

    // 3. Enforce 64 KiB body cap (both Content-Length fast-fail and actual UTF-8 byte count)
    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_CAPTURE_BODY_BYTES) {
        return c.json(
          { code: 'payload_too_large', message: 'Capture payload exceeds the 64 KiB limit' },
          413,
        );
      }
    }

    const rawText = await c.req.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_CAPTURE_BODY_BYTES) {
      return c.json(
        { code: 'payload_too_large', message: 'Capture payload exceeds the 64 KiB limit' },
        413,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
    }

    const input = validateCaptureInput(
      parsed as Record<string, unknown>,
      authKind === 'bearer' ? 'iphone_shortcut' : 'web_modal',
    );
    const rawIdemKey = c.req.header('idempotency-key');
    let idempotencyKey: string | null = null;
    if (rawIdemKey !== undefined && rawIdemKey !== '') {
      const trimmedKey = rawIdemKey.trim();
      if (!/^[\x21-\x7e]{1,192}$/.test(trimmedKey)) {
        throw new ApiError(
          422,
          'invalid_params',
          `Idempotency-Key must be 1–${MAX_CAPTURE_IDEMPOTENCY_KEY_CHARS} printable ASCII characters`,
        );
      }
      idempotencyKey = trimmedKey;
    }

    const receipt = await persistence.createCaptureRecord({
      input,
      actorKind: authKind === 'session' ? 'owner' : 'system',
      tokenId,
      idempotencyKey,
      now: now(),
    });

    if (!receipt.replayed) {
      deps.onRecordChanged?.(receipt.record_id);
    }

    return c.json(receipt, receipt.replayed ? 200 : 201);
  });

  api.get('/capture/tokens', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      return c.json(await tokens.list());
    } catch (err) {
      if (err instanceof CaptureAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/capture/tokens', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
      }
      const body = raw as Record<string, unknown>;
      if (body.ttl_days !== undefined && typeof body.ttl_days !== 'number') {
        throw new ApiError(422, 'invalid_params', 'ttl_days must be an integer between 1 and 365 days');
      }
      const minted = await tokens.mint({
        label: typeof body.label === 'string' ? body.label : '',
        ...(body.ttl_days !== undefined ? { ttl_days: body.ttl_days } : {}),
      });
      return c.json(minted, 201);
    } catch (err) {
      if (err instanceof CaptureAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.delete('/capture/tokens/:id', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      const result = await tokens.revoke(c.req.param('id'));
      return c.json(result);
    } catch (err) {
      if (err instanceof CaptureAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  return { tokens, rateLimiter };
}
