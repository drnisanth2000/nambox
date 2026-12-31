// V2-28b: Pure WebCrypto (`crypto.subtle`) AES-256-GCM + PBKDF2-SHA256 client-side encryption helper.
// ZERO external dependencies. Never logs passphrases, derived keys, or decrypted payloads.
// Binds envelope header metadata (including category) via AES-GCM additionalData (AAD) and validates
// iteration/byte bounds before running PBKDF2. Holds ephemeral passphrase bytes in a wipeable Uint8Array.
import type { VaultCategory, VaultEnvelope, VaultEnvelopeInput } from '../../api/vault'

export const VAULT_PBKDF2_ITERATIONS = 210_000
export const VAULT_MIN_PBKDF2_ITERATIONS = 100_000
export const VAULT_MAX_PBKDF2_ITERATIONS = 2_000_000
export const VAULT_MIN_PASSPHRASE_LEN = 8
const VAULT_SALT_BYTES = 16
const VAULT_MIN_SALT_BYTES = 16
const VAULT_MAX_SALT_BYTES = 64
const VAULT_IV_BYTES = 12
const VAULT_MIN_CIPHERTEXT_BYTES = 17

export interface VaultPlaintextPayload {
  title: string
  username?: string
  secret: string
  url?: string
  notes?: string
}

export class VaultDecryptError extends Error {
  constructor(message = 'Could not decrypt vault item with this passphrase') {
    super(message)
    this.name = 'VaultDecryptError'
  }
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('WebCrypto SubtleCrypto is not available in this browser context')
  }
  return subtle
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function buildVaultItemAad(params: {
  v: number
  alg: string
  kdf: string
  iterations: number
  salt_b64: string
  iv_b64: string
  category: VaultCategory
}): ArrayBuffer {
  const aadText = `nambox-vault:v${params.v}:${params.alg}:${params.kdf}:${params.iterations}:${params.salt_b64}:${params.iv_b64}:${params.category}`
  return toArrayBuffer(new TextEncoder().encode(aadText))
}

async function deriveAesKeyFromBytes(
  passphraseBytes: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  usage: KeyUsage[],
): Promise<CryptoKey> {
  const subtle = getSubtle()
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(passphraseBytes),
    { name: 'PBKDF2' },
    false,
    ['deriveKey'],
  )
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false, // non-extractable
    usage,
  )
}

export interface VaultKeySession {
  readonly isWiped: boolean
  encrypt(
    payload: VaultPlaintextPayload,
    category?: VaultCategory,
    opts?: { iterations?: number },
  ): Promise<VaultEnvelopeInput & { category: VaultCategory }>
  decrypt(
    envelope: Pick<VaultEnvelope, 'v' | 'alg' | 'kdf' | 'iterations' | 'salt_b64' | 'iv_b64' | 'ciphertext_b64' | 'category'>,
  ): Promise<VaultPlaintextPayload>
  wipe(): void
}

/**
 * Creates a wipeable in-memory Vault crypto session.
 * Calling `wipe()` deterministically zeroes the UTF-8 passphrase buffer in RAM.
 */
export function createVaultKeySession(passphrase: string): VaultKeySession {
  if (typeof passphrase !== 'string' || passphrase.length < VAULT_MIN_PASSPHRASE_LEN) {
    throw new Error(`Vault passphrase must be at least ${VAULT_MIN_PASSPHRASE_LEN} characters`)
  }
  let secretBytes: Uint8Array | null = new TextEncoder().encode(passphrase)
  let wiped = false

  return {
    get isWiped() {
      return wiped
    },

    async encrypt(
      payload: VaultPlaintextPayload,
      category: VaultCategory = 'note',
      opts: { iterations?: number } = {},
    ): Promise<VaultEnvelopeInput & { category: VaultCategory }> {
      if (wiped || !secretBytes) {
        throw new Error('Vault is locked')
      }
      const iterations = opts.iterations ?? VAULT_PBKDF2_ITERATIONS
      if (
        !Number.isInteger(iterations)
        || iterations < VAULT_MIN_PBKDF2_ITERATIONS
        || iterations > VAULT_MAX_PBKDF2_ITERATIONS
      ) {
        throw new Error('PBKDF2 iterations out of safe bounds')
      }
      const salt = new Uint8Array(VAULT_SALT_BYTES)
      const iv = new Uint8Array(VAULT_IV_BYTES)
      globalThis.crypto.getRandomValues(salt)
      globalThis.crypto.getRandomValues(iv)

      const saltB64 = bytesToBase64(salt)
      const ivB64 = bytesToBase64(iv)
      const aad = buildVaultItemAad({
        v: 1,
        alg: 'AES-256-GCM',
        kdf: 'PBKDF2-SHA256',
        iterations,
        salt_b64: saltB64,
        iv_b64: ivB64,
        category,
      })

      const key = await deriveAesKeyFromBytes(secretBytes, salt, iterations, ['encrypt'])
      const encoded = new TextEncoder().encode(JSON.stringify(payload))
      try {
        const encryptedBuf = await getSubtle().encrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: aad },
          key,
          toArrayBuffer(encoded),
        )
        return {
          v: 1,
          alg: 'AES-256-GCM',
          kdf: 'PBKDF2-SHA256',
          iterations,
          salt_b64: saltB64,
          iv_b64: ivB64,
          ciphertext_b64: bytesToBase64(new Uint8Array(encryptedBuf)),
          category,
        }
      } finally {
        encoded.fill(0)
      }
    },

    async decrypt(envelope): Promise<VaultPlaintextPayload> {
      if (wiped || !secretBytes) {
        throw new VaultDecryptError('Vault is locked')
      }
      if (envelope.v !== 1 || envelope.alg !== 'AES-256-GCM' || envelope.kdf !== 'PBKDF2-SHA256') {
        throw new VaultDecryptError('Unsupported vault envelope format')
      }
      if (
        !Number.isInteger(envelope.iterations)
        || envelope.iterations < VAULT_MIN_PBKDF2_ITERATIONS
        || envelope.iterations > VAULT_MAX_PBKDF2_ITERATIONS
      ) {
        throw new VaultDecryptError('Vault envelope iterations out of safe bounds')
      }
      let salt: Uint8Array
      let iv: Uint8Array
      let ciphertext: Uint8Array
      try {
        salt = base64ToBytes(envelope.salt_b64)
        iv = base64ToBytes(envelope.iv_b64)
        ciphertext = base64ToBytes(envelope.ciphertext_b64)
      } catch {
        throw new VaultDecryptError('Malformed vault ciphertext')
      }
      if (
        salt.length < VAULT_MIN_SALT_BYTES
        || salt.length > VAULT_MAX_SALT_BYTES
        || iv.length !== VAULT_IV_BYTES
        || ciphertext.length < VAULT_MIN_CIPHERTEXT_BYTES
      ) {
        throw new VaultDecryptError('Malformed vault envelope parameters')
      }

      const aad = buildVaultItemAad({
        v: envelope.v,
        alg: envelope.alg,
        kdf: envelope.kdf,
        iterations: envelope.iterations,
        salt_b64: envelope.salt_b64,
        iv_b64: envelope.iv_b64,
        category: envelope.category,
      })

      const key = await deriveAesKeyFromBytes(secretBytes, salt, envelope.iterations, ['decrypt'])
      let decryptedBuf: ArrayBuffer
      try {
        decryptedBuf = await getSubtle().decrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: aad },
          key,
          toArrayBuffer(ciphertext),
        )
      } catch {
        throw new VaultDecryptError()
      }

      const decryptedBytes = new Uint8Array(decryptedBuf)
      try {
        const parsed = JSON.parse(new TextDecoder().decode(decryptedBytes)) as Partial<VaultPlaintextPayload>
        if (!parsed || typeof parsed !== 'object' || typeof parsed.title !== 'string' || typeof parsed.secret !== 'string') {
          throw new VaultDecryptError('Corrupted vault item payload')
        }
        return {
          title: parsed.title,
          secret: parsed.secret,
          ...(typeof parsed.username === 'string' && parsed.username ? { username: parsed.username } : {}),
          ...(typeof parsed.url === 'string' && parsed.url ? { url: parsed.url } : {}),
          ...(typeof parsed.notes === 'string' && parsed.notes ? { notes: parsed.notes } : {}),
        }
      } catch (err) {
        if (err instanceof VaultDecryptError) throw err
        throw new VaultDecryptError('Corrupted vault item payload')
      } finally {
        decryptedBytes.fill(0)
      }
    },

    wipe(): void {
      if (secretBytes) {
        secretBytes.fill(0)
        secretBytes = null
      }
      wiped = true
    },
  }
}
