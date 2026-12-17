// Mac helper runtime: routes claimed approved jobs by action_type to the local
// filing, folder-cleanup, and agent-handoff handlers, and manages HelperClient polling.
import path from 'node:path';
import { createFolderCleanupHandler } from './cleanup.js';
import { HelperClient } from './client.js';
import { createPdfFilingHandler } from './filing.js';
import { createAgentHandoffHandler } from './handoff.js';

const FORBIDDEN_ROOT_NAME = /^(?:downloads|desktop)$/i;

/**
 * Ensures the configured local filing root is a non-empty absolute path and is never
 * the user's Downloads or Desktop folder (design §7).
 * @param {string} rootDir
 * @returns {string}
 */
export function assertSafeRootDir(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new Error('Helper runtime requires a non-empty rootDir');
  }
  const resolved = path.resolve(rootDir.trim());
  const segments = resolved.split(path.sep).filter(Boolean);
  if (segments.some((seg) => FORBIDDEN_ROOT_NAME.test(seg))) {
    throw new Error('Helper filing root must never be inside Downloads or Desktop');
  }
  return resolved;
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
 *   fetchAttachment?: (job: any) => Promise<Buffer>,
 *   unlockPdf?: (input: { encryptedBytes: Buffer, password: string }) => Promise<Buffer>,
 *   classifyUnlockedPdf?: (unlockedBytes: Buffer) => Promise<{ folder: string, fileName: string }>,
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
    ...(opts.classifyUnlockedPdf ? { classifyUnlockedPdf: opts.classifyUnlockedPdf } : {}),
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

  return new HelperClient({
    serverUrl: opts.serverUrl,
    keychain: opts.keychain,
    handler: dispatchJob,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
  });
}
