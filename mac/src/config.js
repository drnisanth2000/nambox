// Where the Mac app finds the NamBox web address. Pure functions, so they test without Electron.
// PROVISIONAL: the NamBox web address is not chosen yet (F2); until then the owner sets it once.

export const CONFIG_FILE_NAME = 'nambox.json';

/**
 * Checks a NamBox web address. Only https is allowed, except http on this computer for development.
 * An address that carries a user name or password is refused, so no secret sits in a settings file.
 * @param {unknown} value
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }}
 */
export function checkAddress(value) {
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, reason: 'No NamBox address is set' };
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return { ok: false, reason: 'The NamBox address is not a web address' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'The NamBox address must not contain a user name or password' };
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return { ok: false, reason: 'The NamBox address must start with https://' };
  }
  return { ok: true, url };
}

/**
 * Picks the address: the NAMBOX_URL environment variable first (for development), then the settings file.
 * @param {{ env?: Record<string, string | undefined>, fileText?: string | null }} sources
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }}
 */
export function resolveAddress({ env = {}, fileText = null }) {
  if (env.NAMBOX_URL) return checkAddress(env.NAMBOX_URL);
  if (fileText === null) return { ok: false, reason: 'No NamBox address is set' };
  let parsed;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    return { ok: false, reason: `${CONFIG_FILE_NAME} is not valid JSON` };
  }
  return checkAddress(parsed && typeof parsed === 'object' ? parsed.address : undefined);
}
