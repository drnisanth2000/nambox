// D6: Agent hand-off for approved "Prepare the Zoho import" actions (statements and invoices).
// Starts the Agent project's local page on loopback if needed, then opens it in the browser
// with the filed PDF path. Nothing from the private Agent project is copied here.
import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_DOCUMENTS = new Set(['bank_statement', 'invoice']);
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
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
  const isLoopback = parsed.hostname === '127.0.0.1'
    || parsed.hostname === 'localhost'
    || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'http:' || !isLoopback || parsed.username !== '' || parsed.password !== '') {
    throw new Error('Agent hand-off only allows a local http://localhost, http://127.0.0.1, or http://[::1] address');
  }
  return parsed;
}

function assertSafeRelativeSegments(rawPath) {
  const cleaned = rawPath.normalize('NFKC').replace(INVISIBLE_FORMAT, '');
  if (CONTROL_OR_NULL.test(cleaned)) {
    throw new Error('Filed PDF path contains forbidden characters');
  }
  const slashNormalized = cleaned.replaceAll('\\', '/');
  if (slashNormalized.startsWith('/') || path.isAbsolute(rawPath)) {
    throw new Error('Filed PDF path must be relative to the filing root');
  }
  for (const rawSeg of slashNormalized.split('/')) {
    const seg = rawSeg.trim();
    if (!seg || seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) {
      throw new Error('Filed PDF path contains a forbidden segment');
    }
  }
}

/**
 * Checks whether the Agent local page responds 2xx on its health path without following redirects.
 * @param {string} healthUrl
 * @param {typeof fetch} fetchImpl
 * @param {number} timeoutMs
 */
async function isAgentReachable(healthUrl, fetchImpl, timeoutMs) {
  try {
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 1000) : 100;
    const res = await fetchImpl(healthUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(100, ms)),
    });
    const ok = res.ok;
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    return ok;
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
    assertSafeRelativeSegments(relativeFiledPath);

    let rootReal;
    let pdfReal;
    let st;
    try {
      rootReal = await fs.realpath(rootResolved);
      const lexicalPath = path.resolve(rootReal, relativeFiledPath);
      pdfReal = await fs.realpath(lexicalPath);
      st = await fs.stat(pdfReal);
    } catch {
      // Never propagate raw Node fs errors containing local OS usernames or absolute paths.
      throw new Error('Could not find the filed PDF for this hand-off');
    }

    const rel = path.relative(rootReal, pdfReal);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error('Filed PDF path escapes the configured filing root');
    }
    const normalizedRel = rel.split(path.sep).join('/');
    // Re-check forbidden segments on the symlink-resolved path too!
    assertSafeRelativeSegments(normalizedRel);

    if (!st.isFile() || !pdfReal.toLowerCase().endsWith('.pdf')) {
      throw new Error('Hand-off target must be a regular PDF file');
    }

    let startedAgent = false;
    if (!(await isAgentReachable(healthUrl, fetchImpl, pollTimeoutMs))) {
      await deps.startAgent();
      startedAgent = true;

      const deadline = Date.now() + pollTimeoutMs;
      let ready = false;
      while (true) {
        const remaining = deadline - Date.now();
        if (await isAgentReachable(healthUrl, fetchImpl, Math.max(0, remaining))) {
          ready = true;
          break;
        }
        if (Date.now() >= deadline) break;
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
        pdf_path: normalizedRel,
      },
    };
  };
}
