// Only the one export the test setup uses, so we need no @types/node dependency.
declare module 'node:crypto' {
  export const webcrypto: Crypto
}
