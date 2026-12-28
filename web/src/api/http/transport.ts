// R3-02 & C4: Shared HTTP transport for all NamBox /api/v1/* web clients.
// Enforces credentials: 'same-origin', redirect: 'manual' (deterministic CF Access 302
// detection), and 1x bounded auto-retry strictly for read-only requests on transient 502/503/504
// or network TypeError. Never retries mutations, 401, 4xx, or CF re-auth redirects.
import { NetworkError } from '../errors.js';

export const CF_REAUTH_EVENT = 'nambox:cf-reauth';

const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const DEFAULT_RETRY_DELAY_MS = 800;

export class CfReauthError extends NetworkError {
  readonly code = 'cf_reauth' as const;

  constructor(message = 'Your Cloudflare Access session expired — reload to sign back in.') {
    super(message);
    this.name = 'CfReauthError';
  }
}

export interface NamboxFetchOptions {
  /** Optional custom fetch implementation (defaults to globalThis.fetch). */
  fetchImpl?: typeof globalThis.fetch;
  /**
   * Explicitly marks a non-GET request (such as POST /api/v1/records/slim-query) as read-only
   * so it is eligible for the single 800ms transient auto-retry. NEVER set on mutations.
   */
  readOnly?: boolean;
  /** Override retry delay in ms (primarily for fast deterministic unit tests; defaults to 800ms). */
  retryDelayMs?: number;
}

function isCfRedirectResponse(res: Response): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

function dispatchCfReauthEvent(): void {
  const target = globalThis as unknown as {
    dispatchEvent?: (event: Event) => boolean;
    CustomEvent?: typeof CustomEvent;
  };
  if (typeof target.dispatchEvent === 'function' && typeof target.CustomEvent === 'function') {
    target.dispatchEvent(new target.CustomEvent(CF_REAUTH_EVENT));
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function namboxFetch(
  input: Parameters<typeof globalThis.fetch>[0],
  init: RequestInit = {},
  opts: NamboxFetchOptions = {},
): Promise<Response> {
  const fetchFn = opts.fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
  const method = (init.method ?? 'GET').toUpperCase();
  const canRetry = method === 'GET' || opts.readOnly === true;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const requestInit: RequestInit = {
    ...init,
    credentials: 'same-origin',
    redirect: 'manual',
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res: Response;
    try {
      res = await fetchFn(input, requestInit);
    } catch (err) {
      if (canRetry && attempt === 0 && err instanceof TypeError) {
        await delay(retryDelayMs);
        continue;
      }
      throw err;
    }

    if (isCfRedirectResponse(res)) {
      dispatchCfReauthEvent();
      throw new CfReauthError();
    }

    if (canRetry && attempt === 0 && TRANSIENT_STATUSES.has(res.status)) {
      await delay(retryDelayMs);
      continue;
    }

    return res;
  }

  // Unreachable because the loop returns or throws on attempt === 1.
  throw new NetworkError('Could not reach the NamBox server');
}
