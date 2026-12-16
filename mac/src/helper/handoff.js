// D6: Agent hand-off for approved "Prepare the Zoho import" actions (statements and invoices).
// Starts the Agent project's local page on loopback if needed, then opens it in the browser
// with the filed PDF path. Nothing from the private Agent project is copied here.
import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_DOCUMENTS = new Set(['bank_statement', 'invoice']);
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;

/**
 * Verifies the Agent page URL is a local loopback HTTP address (never an external host).
 * @param {string} rawUrl
 * @returns {URL}
 */
export function assertLocalAgentUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Agent page URL is not a valid address');
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'http:' || !isLoopback || parsed.username !== '' || parsed.password !== '') {
    throw new Error('Agent hand-off only allows a local http://localhost or http://127.0.0.1 address');
  }
  return parsed;
}

/**
 * Checks whether the Agent local page responds 2xx on its health path without following redirects.
 * @param {string} healthUrl
 * @param {typeof fetch} fetchImpl
 * @param {number} timeoutMs
 */
async function isAgentReachable(healthUrl, fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(healthUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(100, Math.min(timeoutMs || 1000, 1000))),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Creates a Mac helper handler for approved `agent.handoff` jobs.
 *
 * @param {{
 *   agentUrl: string,
 *   rootDir: string,
 *   resolveFiledPath: (filedActionId: string) => Promise<string | null>,
 *   startAgent: () => Promise<void>,
 *   openBrowser: (url: string) => Promise<void>,
 *   healthPath?: string,
 *   fetchImpl?: typeof fetch,
 *   pollTimeoutMs?: number,
 *   pollStepMs?: number,
 * }} deps
 */
export function createAgentHandoffHandler(deps) {
  const baseUrl = assertLocalAgentUrl(deps.agentUrl);
  const healthPath = deps.healthPath ?? '/health';
  if (typeof healthPath !== 'string' || !healthPath.startsWith('/') || healthPath.startsWith('//')) {
    throw new Error('Agent healthPath must be a root-relative path starting with a single "/"');
  }
  const healthUrlObj = new URL(healthPath, baseUrl);
  if (healthUrlObj.origin !== baseUrl.origin) {
    throw new Error('Agent healthPath must remain on the same local loopback origin');
  }
  const healthUrl = healthUrlObj.toString();

  const pollTimeoutMs = deps.pollTimeoutMs ?? 3000;
  const pollStepMs = deps.pollStepMs ?? 50;
  if (typeof pollTimeoutMs !== 'number' || !Number.isFinite(pollTimeoutMs) || pollTimeoutMs < 0) {
    throw new RangeError('pollTimeoutMs must be a finite non-negative number');
  }
  if (typeof pollStepMs !== 'number' || !Number.isFinite(pollStepMs) || pollStepMs <= 0) {
    throw new RangeError('pollStepMs must be a finite positive number');
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const rootResolved = path.resolve(deps.rootDir);

  /**
   * @param {{ id: string, action_type: string, params: { filed_action_id?: string, document?: string } }} job
   */
  return async function handleAgentHandoffJob(job) {
    if (job.action_type !== 'agent.handoff') {
      throw new Error(`Unsupported action type for agent hand-off handler: ${job.action_type}`);
    }
    const params = job.params ?? {};
    const document = params.document;
    if (typeof document !== 'string' || !ALLOWED_DOCUMENTS.has(document)) {
      throw new Error('Agent hand-off is only available for bank_statement and invoice documents');
    }
    const filedActionId = typeof params.filed_action_id === 'string' ? params.filed_action_id.trim() : '';
    if (!filedActionId) {
      throw new Error('Agent hand-off requires filed_action_id');
    }

    const relativeFiledPath = await deps.resolveFiledPath(filedActionId);
    if (typeof relativeFiledPath !== 'string' || !relativeFiledPath.trim() || CONTROL_OR_NULL.test(relativeFiledPath)) {
      throw new Error('Could not find the filed PDF for this hand-off');
    }
    for (const seg of relativeFiledPath.replaceAll('\\', '/').split('/')) {
      if (seg === '..' || FORBIDDEN_SEGMENT.test(seg.trim())) {
        throw new Error('Filed PDF path contains a forbidden segment');
      }
    }

    const rootReal = await fs.realpath(rootResolved);
    const lexicalPath = path.resolve(rootReal, relativeFiledPath);
    const pdfReal = await fs.realpath(lexicalPath);
    const rel = path.relative(rootReal, pdfReal);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Filed PDF path escapes the configured filing root');
    }
    const st = await fs.stat(pdfReal);
    if (!st.isFile() || !pdfReal.toLowerCase().endsWith('.pdf')) {
      throw new Error('Hand-off target must be a regular PDF file');
    }

    let startedAgent = false;
    if (!(await isAgentReachable(healthUrl, fetchImpl, pollTimeoutMs))) {
      await deps.startAgent();
      startedAgent = true;

      const deadline = Date.now() + pollTimeoutMs;
      let ready = false;
      while (Date.now() <= deadline) {
        const remaining = Math.max(100, deadline - Date.now());
        if (await isAgentReachable(healthUrl, fetchImpl, remaining)) {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, pollStepMs));
      }
      if (!ready) {
        throw new Error('Local Agent page did not become ready in time');
      }
    }

    const targetUrl = new URL('/', baseUrl);
    targetUrl.searchParams.set('document', document);
    targetUrl.searchParams.set('pdf', pdfReal);

    await deps.openBrowser(targetUrl.toString());

    // Keep the receipt free of local OS usernames / absolute filesystem paths.
    return {
      ok: true,
      receipt: {
        agent_origin: baseUrl.origin,
        started_agent: startedAgent,
        document,
        pdf_path: relativeFiledPath,
      },
    };
  };
}
