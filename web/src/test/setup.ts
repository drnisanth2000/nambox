import { webcrypto } from 'node:crypto'

// jsdom does not provide crypto.subtle; Node's Web Crypto fills the gap.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
}
