// D2: macOS Keychain wrapper using the built-in `/usr/bin/security` CLI (zero external packages),
// plus an in-memory fake for automated tests.
// Secrets are passed to `/usr/bin/security -i` over stdin (hex-encoded with `-X`) so plaintext
// tokens never appear in process `argv` or error messages.
import { spawn } from 'node:child_process';

export const SECURITY_BIN = '/usr/bin/security';
export const KEYCHAIN_SERVICE = 'app.nambox.mac.helper';

export const KEYCHAIN_ACCOUNTS = Object.freeze({
  credentials: 'helper_credentials',
  deviceToken: 'device_token',
  cfClientId: 'cf_access_client_id',
  cfClientSecret: 'cf_access_client_secret',
});

const SECURITY_ITEM_NOT_FOUND = 44;

function isNotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === SECURITY_ITEM_NOT_FOUND) return true;
  const stderr = typeof err.stderr === 'string' ? err.stderr : '';
  return stderr.includes('could not be found in the keychain');
}

const SECURITY_TIMEOUT_MS = 10_000;

function defaultRunSecurity(file, args, stdinText) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finishResolve = (val) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(val); } };
    const finishReject = (err) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); reject(err); } };

    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      const err = new Error('Keychain command timed out');
      err.code = 'ETIMEDOUT';
      finishReject(err);
    }, SECURITY_TIMEOUT_MS);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', finishReject);
    child.on('close', (code) => {
      if (code === 0) {
        finishResolve({ stdout, stderr });
      } else {
        const err = new Error(`Keychain command exited with code ${code}`);
        err.code = code;
        err.stderr = stderr;
        finishReject(err);
      }
    });
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

function sanitizeSecurityError(action, err) {
  const code = err && typeof err === 'object' && 'code' in err ? err.code : 'unknown';
  return new Error(`macOS Keychain ${action} failed (code ${code})`);
}

function quoteInteractiveArg(value) {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Keychain argument contains forbidden control characters');
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function assertValidAccount(account) {
  if (typeof account !== 'string' || account.length === 0 || /[\r\n\0]/.test(account) || account.startsWith('-')) {
    throw new Error('Keychain account name is invalid');
  }
}

/**
 * macOS Keychain backed by `/usr/bin/security`.
 * Uses absolute binary path and `security -i` stdin for `set()` so secrets never appear in `argv`.
 */
export class MacKeychain {
  /**
   * @param {{
   *   service?: string,
   *   execFile?: (file: string, args: string[], stdinText?: string) => Promise<{ stdout: string, stderr: string }>,
   * }} [opts]
   */
  constructor(opts = {}) {
    const service = opts.service ?? KEYCHAIN_SERVICE;
    assertValidAccount(service);
    this.service = service;
    this.execFile = opts.execFile ?? defaultRunSecurity;
  }

  /** @param {string} account @param {string} secret */
  async set(account, secret) {
    assertValidAccount(account);
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('Keychain secret value must be a non-empty string');
    }
    const hexSecret = Buffer.from(secret, 'utf8').toString('hex');
    const command = [
      'add-generic-password',
      '-U',
      '-s',
      quoteInteractiveArg(this.service),
      '-a',
      quoteInteractiveArg(account),
      '-X',
      hexSecret,
    ].join(' ') + '\n';

    let result;
    try {
      result = await this.execFile(SECURITY_BIN, ['-i'], command);
    } catch (err) {
      throw sanitizeSecurityError('save', err);
    }
    // `security -i` exits 0 at EOF even when a subcommand fails and prints to stderr.
    if (result && typeof result.stderr === 'string' && result.stderr.trim().length > 0) {
      throw sanitizeSecurityError('save', { code: 'stderr' });
    }
  }

  /** @param {string} account @returns {Promise<string | null>} */
  async get(account) {
    assertValidAccount(account);
    try {
      const { stdout } = await this.execFile(SECURITY_BIN, [
        'find-generic-password',
        '-s',
        this.service,
        '-a',
        account,
        '-w',
      ]);
      const value = stdout.replace(/\r?\n$/, '');
      return value.length > 0 ? value : null;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw sanitizeSecurityError('read', err);
    }
  }

  /** @param {string} account */
  async delete(account) {
    assertValidAccount(account);
    try {
      await this.execFile(SECURITY_BIN, [
        'delete-generic-password',
        '-s',
        this.service,
        '-a',
        account,
      ]);
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw sanitizeSecurityError('delete', err);
    }
  }
}

/** In-memory Keychain stand-in for tests. */
export class InMemoryKeychain {
  constructor() {
    /** @type {Map<string, string>} */
    this.store = new Map();
  }

  /** @param {string} account @param {string} secret */
  async set(account, secret) {
    assertValidAccount(account);
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('Keychain secret value must be a non-empty string');
    }
    this.store.set(account, secret);
  }

  /** @param {string} account @returns {Promise<string | null>} */
  async get(account) {
    assertValidAccount(account);
    return this.store.get(account) ?? null;
  }

  /** @param {string} account */
  async delete(account) {
    assertValidAccount(account);
    this.store.delete(account);
  }
}

/**
 * Saves the helper's paired device token, bound server origin, and optional Cloudflare Access
 * service token atomically as a single Keychain record so credentials are never sent to a
 * different origin and a partial write can never mix credentials.
 * @param {MacKeychain | InMemoryKeychain} keychain
 * @param {{ serverOrigin: string, deviceToken: string, cfClientId?: string | null, cfClientSecret?: string | null }} creds
 */
export async function saveHelperCredentials(keychain, creds) {
  let normalizedOrigin;
  try {
    normalizedOrigin = new URL(creds.serverOrigin).origin;
  } catch {
    throw new Error('Helper credentials require a valid serverOrigin');
  }
  const bundle = JSON.stringify({
    serverOrigin: normalizedOrigin,
    deviceToken: creds.deviceToken,
    cfClientId: creds.cfClientId || null,
    cfClientSecret: creds.cfClientSecret || null,
  });
  await keychain.set(KEYCHAIN_ACCOUNTS.credentials, bundle);
}

/**
 * Loads the helper's paired credentials from Keychain (preferring the atomic bundle,
 * with fallback to legacy individual items whose serverOrigin is null).
 * @param {MacKeychain | InMemoryKeychain} keychain
 * @returns {Promise<{ serverOrigin: string | null, deviceToken: string | null, cfClientId: string | null, cfClientSecret: string | null }>}
 */
export async function loadHelperCredentials(keychain) {
  const raw = await keychain.get(KEYCHAIN_ACCOUNTS.credentials);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        let serverOrigin = null;
        if (typeof parsed.serverOrigin === 'string' && parsed.serverOrigin.length > 0) {
          try {
            serverOrigin = new URL(parsed.serverOrigin).origin;
          } catch {
            serverOrigin = null;
          }
        }
        return {
          serverOrigin,
          deviceToken: typeof parsed.deviceToken === 'string' && parsed.deviceToken.length > 0 ? parsed.deviceToken : null,
          cfClientId: typeof parsed.cfClientId === 'string' && parsed.cfClientId.length > 0 ? parsed.cfClientId : null,
          cfClientSecret: typeof parsed.cfClientSecret === 'string' && parsed.cfClientSecret.length > 0 ? parsed.cfClientSecret : null,
        };
      }
    } catch {
      // Fall through to legacy keys if the bundle was corrupted.
    }
  }
  const [deviceToken, cfClientId, cfClientSecret] = await Promise.all([
    keychain.get(KEYCHAIN_ACCOUNTS.deviceToken),
    keychain.get(KEYCHAIN_ACCOUNTS.cfClientId),
    keychain.get(KEYCHAIN_ACCOUNTS.cfClientSecret),
  ]);
  return { serverOrigin: null, deviceToken, cfClientId, cfClientSecret };
}

/**
 * Clears all helper credentials from Keychain.
 * @param {MacKeychain | InMemoryKeychain} keychain
 */
export async function clearHelperCredentials(keychain) {
  await Promise.all([
    keychain.delete(KEYCHAIN_ACCOUNTS.credentials),
    keychain.delete(KEYCHAIN_ACCOUNTS.deviceToken),
    keychain.delete(KEYCHAIN_ACCOUNTS.cfClientId),
    keychain.delete(KEYCHAIN_ACCOUNTS.cfClientSecret),
  ]);
}
