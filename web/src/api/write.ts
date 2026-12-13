import { NetworkError } from './errors';

export interface CallWriteOptions {
  retries?: number;
  newKey?: () => string;
}

/**
 * Runs one write with one idempotency key. A lost response (NetworkError) is retried with the same
 * key, so the server answers with the stored result instead of writing twice. Anything else is rethrown at once.
 */
export async function callWrite<T>(op: (key: string) => Promise<T>, opts: CallWriteOptions = {}): Promise<T> {
  const retries = opts.retries ?? 2;
  const key = (opts.newKey ?? (() => globalThis.crypto.randomUUID()))();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op(key);
    } catch (e) {
      if (!(e instanceof NetworkError) || attempt >= retries) throw e;
    }
  }
}
