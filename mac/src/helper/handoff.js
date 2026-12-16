// D6: Agent hand-off for approved "Prepare the Zoho import" actions (statements and invoices).
// Starts the Agent project's local page on loopback if needed, then opens it in the browser
// with the filed PDF path. Nothing from the private Agent project is copied here.
import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_DOCUMENTS = new Set(['bank_statement', 'invoice']);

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
 * Checks whether the Agent local page responds 2xx on its health path.
 * @param {string} healthUrl
 * @param {typeof fetch} fetchImpl
 */
async function isAgentReachable(healthUrl, fetchImpl) {
  try {
    const res = await fetchImpl(healthUrl, { method: 'GET' });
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
  const fetchImpl = deps.fetchImpl ?? fetch;
  const pollTimeoutMs = deps.pollTimeoutMs ?? 3000;
  const pollStepMs = deps.pollStepMs ?? 50;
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
    if (!relativeFiledPath) {
      throw new Error('Could not find the filed PDF for this hand-off');
    }
    const absolutePdfPath = path.resolve(rootResolved, relativeFiledPath);
    if (!absolutePdfPath.startsWith(rootResolved + path.sep)) {
      throw new Error('Filed PDF path escapes the configured filing root');
    }
    await fs.access(absolutePdfPath);

    const healthUrl = new URL(healthPath, baseUrl).toString();
    let startedAgent = false;

    if (!(await isAgentReachable(healthUrl, fetchImpl))) {
      await deps.startAgent();
      startedAgent = true;

      const deadline = Date.now() + pollTimeoutMs;
      let ready = false;
      while (Date.now() <= deadline) {
        if (await isAgentReachable(healthUrl, fetchImpl)) {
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
    targetUrl.searchParams.set('pdf', absolutePdfPath);
    const openedUrl = targetUrl.toString();

    await deps.openBrowser(openedUrl);

    return {
      ok: true,
      receipt: {
        opened_url: openedUrl,
        started_agent: startedAgent,
        document,
        pdf_path: relativeFiledPath,
      },
    };
  };
}
