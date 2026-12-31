// A4: dependency-free Node HTTP server bridge for Hono's Web Standard fetch() handler.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hono } from 'hono';

const DEFAULT_MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB
export const STAGED_ATTACHMENT_STAGE_PATH = '/api/v1/mail/attachments/stage';
export const STAGED_ATTACHMENT_MAX_BODY_BYTES = 22 * 1024 * 1024; // 22 MiB (path-scoped C1)
export const VAULT_IMPORT_PATH = '/api/v1/vault/import';
export const VAULT_IMPORT_MAX_BODY_BYTES = 11 * 1024 * 1024; // 11 MiB (authenticated .nbvault import)

export interface ListenOptions {
  host?: string;
  port?: number;
  /** Maximum request body size in bytes before returning 413. Defaults to 1 MiB. */
  maxBodyBytes?: number;
  /** Path-scoped max body bytes for POST /api/v1/mail/attachments/stage. Defaults to 22 MiB. */
  attachmentStageMaxBodyBytes?: number;
  /** Path-scoped max body bytes for authenticated POST /api/v1/vault/import. Defaults to 11 MiB. */
  vaultImportMaxBodyBytes?: number;
  /** Optional allowlist of Host header hostnames (without port) to prevent DNS rebinding. */
  allowedHosts?: readonly string[];
  /** Optional server-side error logger (never logs request bodies or secrets). */
  onError?: (err: unknown, path: string) => void;
}

export interface RunningServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

class RequestLimitError extends Error {
  readonly status: 413 | 421;
  readonly code: 'payload_too_large' | 'misdirected_request';

  constructor(status: 413 | 421, code: 'payload_too_large' | 'misdirected_request', message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function extractHostname(rawHostHeader: string): string | null {
  const trimmed = rawHostHeader.trim();
  if (!trimmed) return null;
  try {
    return new URL(`http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawLen = req.headers['content-length'];
  if (rawLen !== undefined) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(new RequestLimitError(413, 'payload_too_large', 'Request body is too large'));
    }
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new RequestLimitError(413, 'payload_too_large', 'Request body is too large'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function hasSessionCookie(rawCookieHeader: string | string[] | undefined, cookieName = 'nambox_session'): boolean {
  if (!rawCookieHeader) return false;
  const combined = Array.isArray(rawCookieHeader) ? rawCookieHeader.join('; ') : rawCookieHeader;
  for (const part of combined.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name === cookieName && val.length > 0) return true;
  }
  return false;
}

async function toWebRequest(
  req: IncomingMessage,
  allowedHostnames: ReadonlySet<string>,
  maxBodyBytes: number,
  attachmentStageMaxBodyBytes: number,
  vaultImportMaxBodyBytes: number,
  signal: AbortSignal,
): Promise<Request> {
  const rawHost = req.headers.host ?? '127.0.0.1';
  const hostname = extractHostname(rawHost);
  if (!hostname || (allowedHostnames.size > 0 && !allowedHostnames.has(hostname))) {
    throw new RequestLimitError(421, 'misdirected_request', 'Unexpected Host header');
  }
  const url = new URL(req.url ?? '/', `http://${rawHost}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  const method = (req.method ?? 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const init: RequestInit = { method, headers, signal };
  if (hasBody) {
    const authenticated = hasSessionCookie(req.headers.cookie);
    const isAuthenticatedStage =
      method === 'POST'
      && url.pathname === STAGED_ATTACHMENT_STAGE_PATH
      && authenticated;
    const isAuthenticatedVaultImport =
      method === 'POST'
      && url.pathname === VAULT_IMPORT_PATH
      && authenticated;
    const effectiveLimit = isAuthenticatedStage
      ? attachmentStageMaxBodyBytes
      : isAuthenticatedVaultImport
        ? vaultImportMaxBodyBytes
        : maxBodyBytes;
    const body = await readBoundedBody(req, effectiveLimit);
    init.body = new Uint8Array(body);
  }
  return new Request(url, init);
}

async function writeWebResponse(res: ServerResponse, webRes: Response, signal: AbortSignal): Promise<void> {
  res.statusCode = webRes.status;
  const setCookies = webRes.headers.getSetCookie?.() ?? [];
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
  if (!webRes.body) {
    res.end();
    return;
  }
  res.flushHeaders?.();
  const reader = webRes.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    cancelReader();
    if (!res.writableEnded) res.end();
    return;
  }
  signal.addEventListener('abort', cancelReader, { once: true });
  let failed = false;
  try {
    while (!signal.aborted && !res.destroyed && !res.writableEnded) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            res.off('drain', finish);
            res.off('close', finish);
            res.off('error', finish);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          if (signal.aborted) {
            resolve();
            return;
          }
          res.once('drain', finish);
          res.once('close', finish);
          res.once('error', finish);
          signal.addEventListener('abort', finish, { once: true });
        });
      }
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    signal.removeEventListener('abort', cancelReader);
    if (failed || signal.aborted || res.destroyed) cancelReader();
    if (!failed && !signal.aborted && !res.destroyed && !res.writableEnded) res.end();
  }
}

export async function listen(app: Hono, opts: ListenOptions = {}): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError('maxBodyBytes must be a positive integer');
  }
  const attachmentStageMaxBodyBytes = opts.attachmentStageMaxBodyBytes ?? STAGED_ATTACHMENT_MAX_BODY_BYTES;
  if (!Number.isInteger(attachmentStageMaxBodyBytes) || attachmentStageMaxBodyBytes <= 0) {
    throw new RangeError('attachmentStageMaxBodyBytes must be a positive integer');
  }
  const vaultImportMaxBodyBytes = opts.vaultImportMaxBodyBytes ?? VAULT_IMPORT_MAX_BODY_BYTES;
  if (!Number.isInteger(vaultImportMaxBodyBytes) || vaultImportMaxBodyBytes <= 0) {
    throw new RangeError('vaultImportMaxBodyBytes must be a positive integer');
  }

  // Always derive a non-empty Host allowlist so DNS rebinding is blocked on every bind address.
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const defaultHosts = isLoopback
    ? ['127.0.0.1', 'localhost', '[::1]']
    : [formatHostForUrl(host).toLowerCase()];
  const allowedHostnames = new Set<string>(
    opts.allowedHosts
      ? opts.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)
      : defaultHosts,
  );

  const server = createServer((req, res) => {
    const ac = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onResClose);
    void (async () => {
      try {
        const webReq = await toWebRequest(
          req,
          allowedHostnames,
          maxBodyBytes,
          attachmentStageMaxBodyBytes,
          vaultImportMaxBodyBytes,
          ac.signal,
        );
        const webRes = await app.fetch(webReq);
        await writeWebResponse(res, webRes, ac.signal);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (err instanceof RequestLimitError) {
          if (!res.headersSent) {
            res.statusCode = err.status;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            if (err.status === 413) res.setHeader('connection', 'close');
          }
          res.end(JSON.stringify({ code: err.code, message: err.message }));
          return;
        }
        try {
          if (opts.onError) {
            opts.onError(err, req.url ?? '/');
          } else {
            const name = err instanceof Error ? err.name : 'UnknownError';
            console.error(`[nambox] HTTP bridge error (${name}) on ${req.url ?? '/'}`);
          }
        } catch {
          // A failing error logger must never prevent returning the 500 response.
        }
        if (res.headersSent) {
          res.destroy(err instanceof Error ? err : undefined);
          return;
        }
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ code: 'internal_error', message: 'Something went wrong on the server' }));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const url = `http://${formatHostForUrl(host)}:${addr.port}`;

  return {
    server,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
