import { expect, test } from 'vitest'

test('Web Crypto digest is available', () => {
  expect(typeof globalThis.crypto.subtle.digest).toBe('function')
})
