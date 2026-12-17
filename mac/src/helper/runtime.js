// Mac helper runtime: routes claimed approved jobs by action_type to the local
// filing, folder-cleanup, and agent-handoff handlers, and manages HelperClient polling.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createFolderCleanupHandler } from './cleanup.js';
import { HelperClient } from './client.js';
import { createPdfFilingHandler } from './filing.js';
import { createAgentHandoffHandler } from './handoff.js';

const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_ROOT_NAME = /^(?:downloads|desktop)\.?$/i;

function checkPathSegments(p) {
  const segments = p.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    const cleaned = seg.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
    if (FORBIDDEN_ROOT_NAME.test(cleaned)) {
      throw new Error('Helper filing root must never be inside Downloads or Desktop');
    }
  }
}

/**
 * Resolves the deepest existing ancestor of `absPath` via `realpathSync` so a symlinked
 * parent pointing into Downloads or Desktop cannot bypass lexical checks.
 * @param {string} absPath
 * @returns {string}
 */
function resolveDeepestExistingRealpath(absPath) {
  let cursor = absPath;
  const trailing = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return absPath;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Ensures the configured local filing root is a non-empty absolute path (with no control
 * characters) and is never inside the user's Downloads or Desktop folder — either lexically
 * or through a symlinked ancestor (design §7).
 * @param {string} rootDir
 * @returns {string}
 */
export function assertSafeRootDir(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0 || CONTROL_OR_NULL.test(rootDir)) {
    throw new Error('Helper runtime requires a non-empty absolute rootDir');
  }
  const trimmed = rootDir.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new Error('Helper runtime requires an absolute rootDir');
  }
  const resolved = path.resolve(trimmed);
  checkPathSegments(resolved);
  const realResolved = resolveDeepestExistingRealpath(resolved);
  checkPathSegments(realResolved);
  return realResolved;
}

/**
 * Creates a HelperClient wired to the local PDF filing, folder clean-up, and Agent
 * hand-off handlers. Safe to start even when unpaired (HelperClient skips polling
 * until Keychain holds a paired device token).
 *
 * @param {{
 *   serverUrl: string,
 *   rootDir: string,
 *   keychain: import('./keychain.js').MacKeychain | import('./keychain.js').InMemoryKeychain,
 *   fetchImpl?: typeof fetch,
 *   pollIntervalMs?: number,
 *   requestTimeoutMs?: number,
 *   fetchAttachment?: (params: Record<string, unknown>) => Promise<Buffer>,
 *   unlockPdf?: (encryptedBytes: Buffer, password: string) => Promise<Buffer>,
 *   resolveAfterUnlock?: (unlockedBytes: Buffer, params: Record<string, unknown>) => Promise<{ folder: string, fileName: string }>,
 *   agentHandoff?: {
 *     agentUrl: string,
 *     resolveFiledPath: (filedActionId: string) => Promise<string | null>,
 *     startAgent: () => Promise<void>,
 *     openBrowser: (url: string) => Promise<void>,
 *     healthPath?: string,
 *   },
 * }} opts
 */
export function createHelperRuntime(opts) {
  const safeRoot = assertSafeRootDir(opts.rootDir);

  const handleCleanup = createFolderCleanupHandler({ rootDir: safeRoot });
  const handleHandoff = opts.agentHandoff
    ? createAgentHandoffHandler({
      ...opts.agentHandoff,
      rootDir: safeRoot,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    })
    : async () => {
      throw new Error('Agent hand-off is not configured on this helper');
    };
  const handleFiling = createPdfFilingHandler({
    rootDir: safeRoot,
    keychain: opts.keychain,
    fetchAttachment: opts.fetchAttachment ?? (async () => {
      throw new Error('PDF attachment download is not configured on this helper');
    }),
    ...(opts.unlockPdf ? { unlockPdf: opts.unlockPdf } : {}),
    ...(opts.resolveAfterUnlock ? { resolveAfterUnlock: opts.resolveAfterUnlock } : {}),
  });

  /**
   * Dispatches one claimed job to the matching local handler.
   * @param {{ id: string, action_type: string, params: Record<string, unknown> }} job
   */
  async function dispatchJob(job) {
    switch (job.action_type) {
      case 'pdf.file':
        return handleFiling(job);
      case 'file.cleanup':
        return handleCleanup(job);
      case 'agent.handoff':
        return handleHandoff(job);
      default:
        throw new Error(`Unsupported helper action type: ${String(job.action_type)}`);
    }
  }

  const supportedActionTypes = ['file.cleanup'];
  if (typeof opts.fetchAttachment === 'function') {
    supportedActionTypes.push('pdf.file');
  }
  if (opts.agentHandoff) {
    supportedActionTypes.push('agent.handoff');
  }
  const supportsPasswordPdf = typeof opts.unlockPdf === 'function'
    && typeof opts.resolveAfterUnlock === 'function';

  return new HelperClient({
    serverUrl: opts.serverUrl,
    keychain: opts.keychain,
    handler: dispatchJob,
    waitForPairing: true,
    supportedActionTypes,
    supportsPasswordPdf,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
  });
}
