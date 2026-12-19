// V2-06: Same-origin Cloudflare Access Service Token header injector for NamBox.app mainWindow.
// Pure module so it is fully unit-testable without Electron. Never leaks headers cross-origin or logs secrets.

/**
 * Returns a `webRequest.onBeforeSendHeaders` listener that adds Cloudflare Access Service Token
 * headers only when BOTH the outgoing request URL and the stored Keychain credentials match
 * `appUrl.origin`, and both Client ID and Secret are present.
 *
 * @param {{
 *   appUrl: URL,
 *   getCredentials: () => {
 *     serverOrigin: string | null,
 *     cfClientId: string | null,
 *     cfClientSecret: string | null,
 *   } | null,
 * }} opts
 */
export function buildCloudflareHeaderInjector(opts) {
  const expectedOrigin = opts.appUrl.origin;

  /**
   * @param {{ url?: string, requestHeaders?: Record<string, string> }} details
   * @param {(response: { requestHeaders: Record<string, string> }) => void} callback
   */
  return function onBeforeSendHeaders(details, callback) {
    const requestHeaders = { ...(details?.requestHeaders ?? {}) };
    const creds = opts.getCredentials();
    if (
      !creds
      || !creds.serverOrigin
      || creds.serverOrigin !== expectedOrigin
      || !creds.cfClientId
      || !creds.cfClientSecret
      || typeof details?.url !== 'string'
    ) {
      callback({ requestHeaders });
      return;
    }

    let requestOrigin = '';
    try {
      requestOrigin = new URL(details.url).origin;
    } catch {
      callback({ requestHeaders });
      return;
    }

    if (requestOrigin !== expectedOrigin) {
      callback({ requestHeaders });
      return;
    }

    // Remove any case-variant header first so stale values are never sent alongside Keychain tokens.
    for (const key of Object.keys(requestHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'cf-access-client-id' || lower === 'cf-access-client-secret') {
        delete requestHeaders[key];
      }
    }
    requestHeaders['CF-Access-Client-Id'] = creds.cfClientId;
    requestHeaders['CF-Access-Client-Secret'] = creds.cfClientSecret;
    callback({ requestHeaders });
  };
}
