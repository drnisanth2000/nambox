// Mac helper attachment downloader (authenticated via origin-bound Keychain credentials)
// and local password-PDF unlocker backed by `qpdf` (password piped via stdin, never argv or disk).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkAddress } from '../config.js';
import { loadHelperCredentials } from './keychain.js';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_QPDF_PATHS = ['/opt/homebrew/bin/qpdf', '/usr/local/bin/qpdf', '/usr/bin/qpdf'];

async function readBoundedBody(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error('Downloaded attachment exceeds maximum allowed size');
    }
    return buf;
  }
  const reader = res.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Downloaded attachment exceeds maximum allowed size');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Creates a `fetchAttachment(params, job)` adapter for `createHelperRuntime` that downloads
 * the approved PDF bytes from `GET /api/v1/helper/jobs/:id/attachment` using origin-bound
 * Keychain credentials, `X-NamBox-Claim-Id`, `redirect: 'error'`, and streaming size enforcement.
 *
 * @param {{
 *   serverUrl: string,
 *   keychain: import('./keychain.js').MacKeychain | import('./keychain.js').InMemoryKeychain,
 *   fetchImpl?: typeof fetch,
 *   requestTimeoutMs?: number,
 *   maxBytes?: number,
 * }} opts
 */
export function createAttachmentFetcher(opts) {
  const checked = checkAddress(opts.serverUrl);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }
  const baseUrl = checked.url.origin;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  const maxBytes = opts.maxBytes ?? MAX_ATTACHMENT_BYTES;

  /**
   * @param {Record<string, unknown>} _params
   * @param {{ id?: string, claim_id?: string }} [job]
   * @returns {Promise<Buffer>}
   */
  return async function fetchAttachment(_params, job) {
    if (!job || typeof job.id !== 'string' || !job.id || typeof job.claim_id !== 'string' || !job.claim_id) {
      throw new Error('Cannot download attachment without a claimed job id and claim_id');
    }
    const creds = await loadHelperCredentials(opts.keychain);
    if (!creds.deviceToken || !creds.serverOrigin || creds.serverOrigin !== baseUrl) {
      throw new Error('Helper is not paired for this NamBox server');
    }

    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${creds.deviceToken}`,
      'X-NamBox-Claim-Id': job.claim_id,
    };
    if (creds.cfClientId) headers['CF-Access-Client-Id'] = creds.cfClientId;
    if (creds.cfClientSecret) headers['CF-Access-Client-Secret'] = creds.cfClientSecret;

    const res = await fetchImpl(
      `${baseUrl}/api/v1/helper/jobs/${encodeURIComponent(job.id)}/attachment`,
      {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      },
    );
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Attachment download failed with HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers?.get?.('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error('Downloaded attachment exceeds maximum allowed size');
    }
    return readBoundedBody(res, maxBytes);
  };
}

function resolveQpdfBinary(explicitBin) {
  if (typeof explicitBin === 'string' && explicitBin.trim().length > 0) {
    return explicitBin.trim();
  }
  for (const candidate of DEFAULT_QPDF_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Creates a local `unlockPdf(encryptedBytes, password)` adapter using `qpdf`.
 * The password is piped over stdin (`--password-file=-`) so it never touches disk, process
 * `argv`, or error messages. Accepts qpdf exit code 0 (clean) and 3 (succeeded with warnings).
 *
 * @param {{
 *   qpdfBin?: string,
 *   spawnImpl?: typeof spawn,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} [opts]
 */
export function createQpdfUnlocker(opts = {}) {
  const spawnImpl = opts.spawnImpl ?? spawn;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? MAX_ATTACHMENT_BYTES;

  /**
   * @param {Buffer} encryptedBytes
   * @param {string} password
   * @returns {Promise<Buffer>}
   */
  return async function unlockPdf(encryptedBytes, password) {
    const qpdfBin = resolveQpdfBinary(opts.qpdfBin);
    if (!qpdfBin) {
      throw new Error('Local PDF unlock requires qpdf to be installed on this Mac');
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('PDF password must be a non-empty string');
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-qpdf-'));
    try {
      await fs.chmod(tmpDir, 0o700);
      const inFile = path.join(tmpDir, 'in.pdf');
      const outFile = path.join(tmpDir, 'out.pdf');

      await fs.writeFile(inFile, encryptedBytes, { mode: 0o600 });

      await new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let killGraceTimer = null;
        const finishResolve = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (killGraceTimer) clearTimeout(killGraceTimer);
            resolve(undefined);
          }
        };
        const finishReject = (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (killGraceTimer) clearTimeout(killGraceTimer);
            reject(err);
          }
        };

        const child = spawnImpl(qpdfBin, ['--password-file=-', '--decrypt', '--', inFile, outFile], {
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        const timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          // Wait briefly for child to exit before releasing finally cleanup.
          killGraceTimer = setTimeout(() => finishReject(new Error('PDF unlock timed out')), 250);
        }, timeoutMs);

        if (child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.end(password, 'utf8');
        }

        child.on('error', () => finishReject(new Error('Could not run qpdf to unlock PDF')));
        child.on('close', (code) => {
          if (timedOut) {
            finishReject(new Error('PDF unlock timed out'));
          } else if (code === 0 || code === 3) {
            finishResolve();
          } else {
            // Never propagate qpdf stderr (may contain PDF metadata or password hints).
            finishReject(new Error(`PDF unlock failed (exit ${code ?? 'unknown'})`));
          }
        });
      });

      const st = await fs.stat(outFile);
      if (st.size > maxBytes) {
        throw new Error('Unlocked PDF exceeds maximum allowed size');
      }
      return await fs.readFile(outFile);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
