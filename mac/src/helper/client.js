// D2: Mac helper outbound client.
// Connects out to the NamBox server (never accepts inbound connections), authenticates with
// the paired device token + Cloudflare Access service token from Keychain, polls for approved
// jobs, executes them locally via an injected handler, and posts back receipts.
import { checkAddress } from '../config.js';
import { loadHelperCredentials, saveHelperCredentials } from './keychain.js';

export class HelperClientError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.name = 'HelperClientError';
    this.status = status;
    this.code = code;
  }
}

function buildHeaders(creds) {
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  if (creds.deviceToken) {
    headers.Authorization = `Bearer ${creds.deviceToken}`;
  }
  if (creds.cfClientId) {
    headers['CF-Access-Client-Id'] = creds.cfClientId;
  }
  if (creds.cfClientSecret) {
    headers['CF-Access-Client-Secret'] = creds.cfClientSecret;
  }
  return headers;
}

export class HelperClient {
  /**
   * @param {{
   *   serverUrl: string,
   *   keychain: import('./keychain.js').MacKeychain | import('./keychain.js').InMemoryKeychain,
   *   handler: (job: any) => Promise<Record<string, unknown> | void>,
   *   fetchImpl?: typeof fetch,
   *   pollIntervalMs?: number,
   * }} opts
   */
  constructor(opts) {
    const checked = checkAddress(opts.serverUrl);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    if (typeof opts.handler !== 'function') {
      throw new TypeError('HelperClient requires a handler function');
    }
    const pollIntervalMs = opts.pollIntervalMs ?? 5000;
    if (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError('pollIntervalMs must be a finite positive number');
    }
    this.baseUrl = checked.url.origin;
    this.keychain = opts.keychain;
    this.handler = opts.handler;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.pollIntervalMs = pollIntervalMs;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.timer = null;
    this.running = false;
    this.runId = 0;
  }

  /**
   * Exchanges a one-time pairing code for a device token and saves both the device token
   * and the Cloudflare Access service token into Keychain.
   * @param {{
   *   pairingCode: string,
   *   deviceName?: string,
   *   cfClientId?: string | null,
   *   cfClientSecret?: string | null,
   * }} input
   */
  async pair(input) {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/helper/pair`, {
      method: 'POST',
      headers: buildHeaders({
        deviceToken: null,
        cfClientId: input.cfClientId ?? null,
        cfClientSecret: input.cfClientSecret ?? null,
      }),
      body: JSON.stringify({
        code: input.pairingCode,
        ...(input.deviceName !== undefined ? { device_name: input.deviceName } : {}),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new HelperClientError(
        res.status,
        typeof data.code === 'string' ? data.code : 'pair_failed',
        typeof data.message === 'string' ? data.message : 'Pairing failed',
      );
    }
    if (typeof data.device_token !== 'string' || !data.device) {
      throw new HelperClientError(500, 'invalid_response', 'Server returned an incomplete pairing response');
    }

    await saveHelperCredentials(this.keychain, {
      deviceToken: data.device_token,
      cfClientId: input.cfClientId ?? null,
      cfClientSecret: input.cfClientSecret ?? null,
    });
    return { device: data.device };
  }

  /**
   * Performs one outbound poll cycle: claims at most one approved job, runs the local handler,
   * and reports the receipt or failure back to the server.
   * Handlers may return either a plain receipt object (treated as ok: true) or a structured
   * `{ ok: boolean, receipt?: Record<string, unknown>, error?: string }` result.
   * @returns {Promise<
   *   | { status: 'unpaired' }
   *   | { status: 'unauthorized', statusCode: number }
   *   | { status: 'idle' }
   *   | { status: 'processed', job: any, ok: boolean, receipt?: Record<string, unknown>, error?: string }
   * >}
   */
  async pollOnce() {
    const creds = await loadHelperCredentials(this.keychain);
    if (!creds.deviceToken) {
      return { status: 'unpaired' };
    }

    const claimRes = await this.fetchImpl(`${this.baseUrl}/api/v1/helper/jobs/claim`, {
      method: 'POST',
      headers: buildHeaders(creds),
      body: '{}',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (claimRes.status === 401 || claimRes.status === 403) {
      return { status: 'unauthorized', statusCode: claimRes.status };
    }
    if (!claimRes.ok) {
      const errData = await claimRes.json().catch(() => ({}));
      throw new HelperClientError(
        claimRes.status,
        typeof errData.code === 'string' ? errData.code : 'claim_failed',
        typeof errData.message === 'string' ? errData.message : 'Could not poll for helper jobs',
      );
    }

    const payload = await claimRes.json();
    const job = payload && typeof payload === 'object' ? payload.job : null;
    if (!job) {
      return { status: 'idle' };
    }

    let ok = true;
    /** @type {Record<string, unknown> | undefined} */
    let receipt;
    /** @type {string | undefined} */
    let errorMessage;

    try {
      const result = await this.handler(job);
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (typeof result.ok === 'boolean') {
          ok = result.ok;
          if (result.receipt && typeof result.receipt === 'object' && !Array.isArray(result.receipt)) {
            receipt = result.receipt;
          }
          if (!ok && typeof result.error === 'string' && result.error.length > 0) {
            errorMessage = result.error;
          }
        } else {
          receipt = result;
        }
      }
    } catch (err) {
      ok = false;
      errorMessage = err instanceof Error ? err.message : 'Local job execution failed';
    }

    const reportRes = await this.fetchImpl(
      `${this.baseUrl}/api/v1/helper/jobs/${encodeURIComponent(job.id)}/result`,
      {
        method: 'POST',
        headers: buildHeaders(creds),
        body: JSON.stringify({
          ok,
          ...(receipt !== undefined ? { receipt } : {}),
          ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        }),
      },
    );

    if (reportRes.status === 401 || reportRes.status === 403) {
      return { status: 'unauthorized', statusCode: reportRes.status };
    }
    if (!reportRes.ok) {
      const errData = await reportRes.json().catch(() => ({}));
      throw new HelperClientError(
        reportRes.status,
        typeof errData.code === 'string' ? errData.code : 'report_failed',
        typeof errData.message === 'string' ? errData.message : 'Could not report job result',
      );
    }

    return {
      status: 'processed',
      job,
      ok,
      ...(receipt !== undefined ? { receipt } : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    };
  }

  /** Starts the background polling loop; automatically stops if credentials are revoked (401). */
  start(onEvent) {
    if (this.running) return;
    this.running = true;
    const myRunId = ++this.runId;

    const tick = async () => {
      if (!this.running || this.runId !== myRunId) return;
      try {
        const result = await this.pollOnce();
        if (this.runId !== myRunId) return;
        if (onEvent) onEvent(result);
        if (result.status === 'unauthorized' || result.status === 'unpaired') {
          this.stop();
          return;
        }
      } catch (err) {
        if (this.runId !== myRunId) return;
        if (onEvent) onEvent({ status: 'error', error: err });
      }
      if (this.running && this.runId === myRunId) {
        this.timer = setTimeout(tick, this.pollIntervalMs);
      }
    };

    void tick();
  }

  stop() {
    this.running = false;
    this.runId += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
