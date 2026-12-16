// D2: macOS Keychain wrapper using the built-in `security` CLI (zero external packages),
// plus an in-memory fake for automated tests.
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export const KEYCHAIN_SERVICE = 'app.nambox.mac.helper';

export const KEYCHAIN_ACCOUNTS = Object.freeze({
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

/**
 * macOS Keychain backed by `/usr/bin/security`.
 * Uses `execFile` (never a shell) so secret values are never shell-interpreted.
 */
export class MacKeychain {
  /**
   * @param {{ service?: string, execFile?: (file: string, args: string[]) => Promise<{ stdout: string, stderr: string }> }} [opts]
   */
  constructor(opts = {}) {
    this.service = opts.service ?? KEYCHAIN_SERVICE;
    this.execFile = opts.execFile ?? ((file, args) => execFileAsync(file, args, { encoding: 'utf8' }));
  }

  /** @param {string} account @param {string} secret */
  async set(account, secret) {
    if (typeof account !== 'string' || account.length === 0) {
      throw new Error('Keychain account name is required');
    }
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('Keychain secret value must be a non-empty string');
    }
    await this.execFile('security', [
      'add-generic-password',
      '-U',
      '-s',
      this.service,
      '-a',
      account,
      '-w',
      secret,
    ]);
  }

  /** @param {string} account @returns {Promise<string | null>} */
  async get(account) {
    try {
      const { stdout } = await this.execFile('security', [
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
      throw err;
    }
  }

  /** @param {string} account */
  async delete(account) {
    try {
      await this.execFile('security', [
        'delete-generic-password',
        '-s',
        this.service,
        '-a',
        account,
      ]);
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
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
    if (typeof account !== 'string' || account.length === 0) {
      throw new Error('Keychain account name is required');
    }
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('Keychain secret value must be a non-empty string');
    }
    this.store.set(account, secret);
  }

  /** @param {string} account @returns {Promise<string | null>} */
  async get(account) {
    return this.store.get(account) ?? null;
  }

  /** @param {string} account */
  async delete(account) {
    this.store.delete(account);
  }
}

/**
 * Saves the helper's paired device token and optional Cloudflare Access service token in Keychain.
 * @param {MacKeychain | InMemoryKeychain} keychain
 * @param {{ deviceToken: string, cfClientId?: string | null, cfClientSecret?: string | null }} creds
 */
export async function saveHelperCredentials(keychain, creds) {
  await keychain.set(KEYCHAIN_ACCOUNTS.deviceToken, creds.deviceToken);
  if (creds.cfClientId) {
    await keychain.set(KEYCHAIN_ACCOUNTS.cfClientId, creds.cfClientId);
  } else {
    await keychain.delete(KEYCHAIN_ACCOUNTS.cfClientId);
  }
  if (creds.cfClientSecret) {
    await keychain.set(KEYCHAIN_ACCOUNTS.cfClientSecret, creds.cfClientSecret);
  } else {
    await keychain.delete(KEYCHAIN_ACCOUNTS.cfClientSecret);
  }
}

/**
 * Loads the helper's paired credentials from Keychain.
 * @param {MacKeychain | InMemoryKeychain} keychain
 * @returns {Promise<{ deviceToken: string | null, cfClientId: string | null, cfClientSecret: string | null }>}
 */
export async function loadHelperCredentials(keychain) {
  const [deviceToken, cfClientId, cfClientSecret] = await Promise.all([
    keychain.get(KEYCHAIN_ACCOUNTS.deviceToken),
    keychain.get(KEYCHAIN_ACCOUNTS.cfClientId),
    keychain.get(KEYCHAIN_ACCOUNTS.cfClientSecret),
  ]);
  return { deviceToken, cfClientId, cfClientSecret };
}

/**
 * Clears all helper credentials from Keychain.
 * @param {MacKeychain | InMemoryKeychain} keychain
 */
export async function clearHelperCredentials(keychain) {
  await Promise.all([
    keychain.delete(KEYCHAIN_ACCOUNTS.deviceToken),
    keychain.delete(KEYCHAIN_ACCOUNTS.cfClientId),
    keychain.delete(KEYCHAIN_ACCOUNTS.cfClientSecret),
  ]);
}
