// V2-06: Same-origin Cloudflare Access Service Token header injector for NamBox.app mainWindow.
// Pure module so it is fully unit-testable without Electron. Never leaks headers cross-origin or logs secrets.

/**
 * Returns a `webRequest.onBeforeSendHeaders` listener that adds Cloudflare Access Service Token
 * headers only when BOTH the outgoing request URL and the stored Keychain credentials match
 * `appUrl.origin`, and both Client ID and Secret are present.
 *
 * @param {{
 *   appUrl?: URL,
 *   getAppOrigin?: () => string | null,
 *   getMainWebContentsId?: () => number | null,
 *   getCredentials: () => {
 *     serverOrigin: string | null,
 *     cfClientId: string | null,
 *     cfClientSecret: string | null,
 *   } | null,
 * }} opts
 */
export function buildCloudflareHeaderInjector(opts) {
  const resolveOrigin = opts.getAppOrigin ?? (() => opts.appUrl?.origin ?? null);

  /**
   * @param {{ url?: string, webContentsId?: number, requestHeaders?: Record<string, string> }} details
   * @param {(response: { requestHeaders: Record<string, string> }) => void} callback
   */
  return function onBeforeSendHeaders(details, callback) {
    const requestHeaders = { ...(details?.requestHeaders ?? {}) };
    // Always strip any pre-existing CF Access headers first so redirects or third-party
    // requests can never carry stale or leaked Service Token credentials.
    for (const key of Object.keys(requestHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'cf-access-client-id' || lower === 'cf-access-client-secret') {
        delete requestHeaders[key];
      }
    }

    const expectedWcId = opts.getMainWebContentsId?.() ?? null;
    if (expectedWcId !== null && details?.webContentsId !== expectedWcId) {
      callback({ requestHeaders });
      return;
    }

    const expectedOrigin = resolveOrigin();
    const creds = opts.getCredentials();
    if (
      !expectedOrigin
      || !creds
      || !creds.serverOrigin
      || creds.serverOrigin !== expectedOrigin
      || !creds.cfClientId
      || !creds.cfClientSecret
      || typeof details?.url !== 'string'
    ) {
      callback({ requestHeaders });
      return;
    }

    let parsed;
    try {
      parsed = new URL(details.url);
    } catch {
      callback({ requestHeaders });
      return;
    }

    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.origin !== expectedOrigin) {
      callback({ requestHeaders });
      return;
    }

    requestHeaders['CF-Access-Client-Id'] = creds.cfClientId;
    requestHeaders['CF-Access-Client-Secret'] = creds.cfClientSecret;
    callback({ requestHeaders });
  };
}
