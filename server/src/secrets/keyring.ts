// A6: the master keys that seal secrets (decision 240). They are read once, when the server starts,
// and never written anywhere. In tests the key is made up; on the server it comes from Oracle's
// vault, and how it is read there is settled in F2 (hosting).
import { inspect } from 'node:util';

export interface MasterKey {
  version: number;
  key: Buffer;
}

const KEY_BYTES = 32;
/** The database stores the version as a 32-bit integer. */
const MAX_VERSION = 2_147_483_647;

export class Keyring {
  readonly #keys = new Map<number, Buffer>();
  readonly #current: number;

  constructor(keys: MasterKey[]) {
    if (keys.length === 0) throw new Error('the secrets keyring needs at least one key');
    for (const { version, key } of keys) {
      if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION) {
        throw new Error(`a key version must be a whole number from 1 to ${MAX_VERSION}`);
      }
      if (key.length !== KEY_BYTES) throw new Error(`secrets key version ${version} must be ${KEY_BYTES} bytes`);
      if (this.#keys.has(version)) throw new Error(`secrets key version ${version} is listed twice`);
      this.#keys.set(version, Buffer.from(key));
    }
    this.#current = Math.max(...this.#keys.keys());
  }

  /** New secrets are sealed with the newest key. */
  get currentVersion(): number {
    return this.#current;
  }

  /** A copy, so a caller cannot change the key the keyring holds. */
  key(version: number): Buffer | undefined {
    const key = this.#keys.get(version);
    return key ? Buffer.from(key) : undefined;
  }

  // Never show key bytes, whether logged, printed or turned into JSON.
  toJSON(): string {
    return '[Keyring]';
  }
  toString(): string {
    return '[Keyring]';
  }
  [inspect.custom](): string {
    return '[Keyring]';
  }
}

/**
 * Reads NAMBOX_SECRET_KEYS: one or more `version:base64key` pairs separated by commas, such as
 * `1:<44 base64 characters>,2:<...>`. The highest version seals new secrets; older ones stay only
 * to open rows not yet re-sealed.
 */
export function keyringFromEnv(env: NodeJS.ProcessEnv = process.env): Keyring {
  const raw = env.NAMBOX_SECRET_KEYS;
  if (!raw) throw new Error('NAMBOX_SECRET_KEYS is not set');
  const keys = raw.split(',').map((part, i) => {
    const m = /^\s*(\d+):([A-Za-z0-9+/]+={0,2})\s*$/.exec(part);
    if (!m) throw new Error(`NAMBOX_SECRET_KEYS entry ${i + 1} is not version:base64`);
    return { version: Number(m[1]), key: Buffer.from(m[2]!, 'base64') };
  });
  return new Keyring(keys);
}
