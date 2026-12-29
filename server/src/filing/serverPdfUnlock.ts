// W2-D4 (Rule 6 Approved): Opt-in in-memory HTTP client for the isolated `pdf-unlock` sidecar.
// - Never writes decrypted bytes or passwords to disk.
// - Never logs passwords, PDF bytes, or extracted page text.
// - Wipes temporary buffers in `finally` (`V2-25`).
import { wipeBuffer } from './gdrive.js';

export interface ServerPdfUnlockRequest {
  encryptedBytes: Buffer;
  password?: string | null;
  returnUnlockedPdf?: boolean;
}

export interface ServerPdfUnlockResponse {
  pagesText: string[];
  unlockedPdfBytes?: Buffer;
}

export interface ServerPdfUnlocker {
  unlockInMemory(input: ServerPdfUnlockRequest): Promise<ServerPdfUnlockResponse>;
}

export interface HttpServerPdfUnlockerOptions {
  /** Internal-only Docker network URL, e.g. `http://pdf_unlock:5002`. */
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class ServerPdfUnlockError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ServerPdfUnlockError';
    this.status = status;
    this.code = code;
  }
}

export function createHttpServerPdfUnlocker(
  options: HttpServerPdfUnlockerOptions,
): ServerPdfUnlocker {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    async unlockInMemory(input: ServerPdfUnlockRequest): Promise<ServerPdfUnlockResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let bodyBuf: Buffer | null = null;
      try {
        const payload: Record<string, unknown> = {
          pdf_base64: input.encryptedBytes.toString('base64'),
          return_unlocked_pdf: input.returnUnlockedPdf === true,
          ...(typeof input.password === 'string' && input.password.length > 0
            ? { password: input.password }
            : {}),
        };
        bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
        // Zero-copy view over bodyBuf so wipeBuffer(bodyBuf) in finally zeroes the transmitted bytes.
        const bodyView = new Uint8Array(bodyBuf.buffer, bodyBuf.byteOffset, bodyBuf.byteLength);
        const res = await fetchFn(`${baseUrl}/unlock-extract`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyView,
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !data || data.ok !== true) {
          const code = typeof data?.code === 'string' ? data.code : 'pdf_unlock_failed';
          throw new ServerPdfUnlockError(
            res.status || 502,
            code,
            'Server-side in-memory PDF unlock failed',
          );
        }
        const pagesText = Array.isArray(data.pages_text)
          ? data.pages_text.filter((p): p is string => typeof p === 'string')
          : [];
        let unlockedPdfBytes: Buffer | undefined;
        if (input.returnUnlockedPdf) {
          if (typeof data.unlocked_pdf_base64 !== 'string' || !data.unlocked_pdf_base64) {
            throw new ServerPdfUnlockError(
              502,
              'pdf_unlock_missing_bytes',
              'Server-side PDF unlock helper did not return unlocked PDF bytes',
            );
          }
          unlockedPdfBytes = Buffer.from(data.unlocked_pdf_base64, 'base64');
        }
        return {
          pagesText,
          ...(unlockedPdfBytes !== undefined ? { unlockedPdfBytes } : {}),
        };
      } finally {
        clearTimeout(timer);
        if (bodyBuf) wipeBuffer(bodyBuf);
      }
    },
  };
}
