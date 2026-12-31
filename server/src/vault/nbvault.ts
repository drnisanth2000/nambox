// V2-28b: Portable `.nbvault` v1 encrypted bundle codec & zero-knowledge envelope schemas.
// Uses ONLY Node built-in `node:crypto` (AES-256-GCM + scryptSync) and Zod (no new deps).
// Never logs passphrases, derived keys, or decrypted payloads; zeroes derived key buffers in finally.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { z } from 'zod';

export const NBVAULT_FORMAT = 'nbvault' as const;
export const NBVAULT_VERSION = 1 as const;
export const NBVAULT_KDF = 'scrypt' as const;
export const NBVAULT_CIPHER = 'aes-256-gcm' as const;

export const NBVAULT_SALT_BYTES = 32;
export const NBVAULT_IV_BYTES = 12;
export const NBVAULT_AUTH_TAG_BYTES = 16;
export const NBVAULT_KEY_BYTES = 32;

export const MAX_NBVAULT_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap
export const MAX_VAULT_ITEMS_PER_BUNDLE = 2000;
export const MAX_VAULT_CIPHERTEXT_BYTES = 512 * 1024; // 512 KiB per item
export const MIN_VAULT_CIPHERTEXT_BYTES = 17; // >= 1 byte ciphertext + 16-byte GCM auth tag
export const MIN_PASSPHRASE_LENGTH = 8;
export const MAX_PASSPHRASE_LENGTH = 512;

export const DEFAULT_SCRYPT_N = 16_384;
export const MIN_SCRYPT_N = 16_384;
export const MAX_SCRYPT_N = 65_536;
export const DEFAULT_SCRYPT_R = 8;
export const MIN_SCRYPT_R = 8;
export const MAX_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
export const MIN_SCRYPT_P = 1;
export const MAX_SCRYPT_P = 2;
export const SCRYPT_MAXMEM_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap (128 * N * r <= 64 MiB)

const BASE64_CHARS_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export class NbVaultValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'NbVaultValidationError';
  }
}

export class NbVaultCryptoError extends Error {
  readonly status = 400 as const;
  readonly code = 'vault_decrypt_failed' as const;
  constructor(message = 'Invalid passphrase or tampered .nbvault bundle') {
    super(message);
    this.name = 'NbVaultCryptoError';
  }
}

export const VaultCategorySchema = z.enum(['note', 'credential', 'recovery', 'document']);
export type VaultCategory = z.infer<typeof VaultCategorySchema>;

export function decodeStrictBase64(raw: string, label: string, minBytes: number, maxBytes: number): Buffer {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length % 4 !== 0 || !BASE64_CHARS_RE.test(raw)) {
    throw new NbVaultValidationError(`${label} must be valid base64`);
  }
  const buf = Buffer.from(raw, 'base64');
  if (buf.length < minBytes || buf.length > maxBytes || buf.toString('base64') !== raw) {
    throw new NbVaultValidationError(`${label} byte length must be between ${minBytes} and ${maxBytes}`);
  }
  return buf;
}

export function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Strict opaque client-encrypted envelope schema.
 * Rejects any unexpected plaintext fields (`.strict()`) so plaintext titles/bodies/secrets
 * can never be accepted by the server.
 */
export const VaultEnvelopeInputSchema = z.object({
  v: z.literal(1),
  alg: z.literal('AES-256-GCM'),
  kdf: z.literal('PBKDF2-SHA256'),
  iterations: z.number().int().min(100_000).max(2_000_000),
  salt_b64: z.string().min(1).max(128),
  iv_b64: z.string().min(1).max(32),
  ciphertext_b64: z.string().min(1).max(Math.ceil((MAX_VAULT_CIPHERTEXT_BYTES * 4) / 3) + 8),
  category: VaultCategorySchema.optional(),
}).strict();

export type VaultEnvelopeInput = z.infer<typeof VaultEnvelopeInputSchema>;

export interface ValidatedVaultEnvelope {
  v: 1;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt_b64: string;
  iv_b64: string;
  ciphertext_b64: string;
  ciphertext_bytes: Buffer;
  ciphertext_sha256: string;
  category: VaultCategory;
}

export function validateVaultEnvelope(raw: unknown): ValidatedVaultEnvelope {
  const parsed = VaultEnvelopeInputSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new NbVaultValidationError(
      first ? `Invalid vault envelope (${first.path.join('.') || 'root'}): ${first.message}` : 'Invalid vault envelope',
    );
  }
  const env = parsed.data;
  decodeStrictBase64(env.salt_b64, 'salt_b64', 16, 64);
  decodeStrictBase64(env.iv_b64, 'iv_b64', NBVAULT_IV_BYTES, NBVAULT_IV_BYTES);
  const ciphertextBytes = decodeStrictBase64(
    env.ciphertext_b64,
    'ciphertext_b64',
    MIN_VAULT_CIPHERTEXT_BYTES,
    MAX_VAULT_CIPHERTEXT_BYTES,
  );
  return {
    v: env.v,
    alg: env.alg,
    kdf: env.kdf,
    iterations: env.iterations,
    salt_b64: env.salt_b64,
    iv_b64: env.iv_b64,
    ciphertext_b64: env.ciphertext_b64,
    ciphertext_bytes: ciphertextBytes,
    ciphertext_sha256: sha256Hex(ciphertextBytes),
    category: env.category ?? 'note',
  };
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export const ScryptParamsSchema = z.object({
  N: z.number().int().min(MIN_SCRYPT_N).max(MAX_SCRYPT_N).refine(isPowerOfTwo, 'N must be a power of two'),
  r: z.number().int().min(MIN_SCRYPT_R).max(MAX_SCRYPT_R),
  p: z.number().int().min(MIN_SCRYPT_P).max(MAX_SCRYPT_P),
  dkLen: z.literal(NBVAULT_KEY_BYTES),
}).strict().refine(
  (params) => 128 * params.N * params.r <= SCRYPT_MAXMEM_BYTES,
  'scrypt memory cost (128 * N * r) exceeds 64 MiB cap',
);

export type ScryptParams = z.infer<typeof ScryptParamsSchema>;

export const NbVaultBundleSchema = z.object({
  format: z.literal(NBVAULT_FORMAT),
  version: z.literal(NBVAULT_VERSION),
  kdf: z.literal(NBVAULT_KDF),
  kdf_params: ScryptParamsSchema,
  cipher: z.literal(NBVAULT_CIPHER),
  salt_b64: z.string().min(1).max(128),
  iv_b64: z.string().min(1).max(64),
  auth_tag_b64: z.string().min(1).max(64),
  ciphertext_b64: z.string().min(1),
}).strict();

export type NbVaultBundle = z.infer<typeof NbVaultBundleSchema>;

const NbVaultPayloadSchema = z.object({
  exported_at: z.string().min(1).max(64),
  item_count: z.number().int().min(0).max(MAX_VAULT_ITEMS_PER_BUNDLE),
  items: z.array(VaultEnvelopeInputSchema).max(MAX_VAULT_ITEMS_PER_BUNDLE),
}).strict();

export interface UnsealedNbVaultPayload {
  exported_at: string;
  items: ValidatedVaultEnvelope[];
}

export function validatePassphrase(passphrase: unknown): string {
  if (typeof passphrase !== 'string') {
    throw new NbVaultValidationError('Passphrase must be a string');
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new NbVaultValidationError(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
    throw new NbVaultValidationError(`Passphrase must be at most ${MAX_PASSPHRASE_LENGTH} characters`);
  }
  return passphrase;
}

function buildNbVaultAad(params: {
  version: number;
  kdf: string;
  kdf_params: ScryptParams;
  cipher: string;
  salt_b64: string;
  iv_b64: string;
}): Buffer {
  return Buffer.from(
    `${NBVAULT_FORMAT}:v${params.version}:${params.kdf}:${params.kdf_params.N}:${params.kdf_params.r}:${params.kdf_params.p}:${params.kdf_params.dkLen}:${params.cipher}:${params.salt_b64}:${params.iv_b64}`,
    'utf8',
  );
}

function deriveScryptKeyAsync(passphrase: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      passphrase,
      salt,
      NBVAULT_KEY_BYTES,
      {
        N: params.N,
        r: params.r,
        p: params.p,
        // Node requires maxmem > 128 * N * r; keep tight ceiling above our 64 MiB cost cap.
        maxmem: SCRYPT_MAXMEM_BYTES + 8 * 1024 * 1024,
      },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

export interface SealNbVaultOptions {
  scryptParams?: Partial<Omit<ScryptParams, 'dkLen'>>;
  exportedAt?: string;
}

/**
 * Seals an array of opaque client-encrypted vault envelopes into a portable `.nbvault` v1 JSON bundle
 * protected by an outer AES-256-GCM + async scrypt layer with header-bound AAD.
 */
export async function sealNbVaultBundle(
  items: readonly VaultEnvelopeInput[],
  passphrase: string,
  opts: SealNbVaultOptions = {},
): Promise<NbVaultBundle> {
  const validPassphrase = validatePassphrase(passphrase);
  if (!Array.isArray(items) || items.length > MAX_VAULT_ITEMS_PER_BUNDLE) {
    throw new NbVaultValidationError(`Bundle cannot exceed ${MAX_VAULT_ITEMS_PER_BUNDLE} items`);
  }
  const validatedItems = items.map((item) => {
    const v = validateVaultEnvelope(item);
    return {
      v: v.v,
      alg: v.alg,
      kdf: v.kdf,
      iterations: v.iterations,
      salt_b64: v.salt_b64,
      iv_b64: v.iv_b64,
      ciphertext_b64: v.ciphertext_b64,
      category: v.category,
    } satisfies VaultEnvelopeInput;
  });

  const kdfParamsParsed = ScryptParamsSchema.safeParse({
    N: opts.scryptParams?.N ?? DEFAULT_SCRYPT_N,
    r: opts.scryptParams?.r ?? DEFAULT_SCRYPT_R,
    p: opts.scryptParams?.p ?? DEFAULT_SCRYPT_P,
    dkLen: NBVAULT_KEY_BYTES,
  });
  if (!kdfParamsParsed.success) {
    throw new NbVaultValidationError('Invalid scrypt parameters');
  }
  const kdfParams = kdfParamsParsed.data;

  const payloadBuf = Buffer.from(
    JSON.stringify({
      exported_at: opts.exportedAt ?? new Date().toISOString(),
      item_count: validatedItems.length,
      items: validatedItems,
    }),
    'utf8',
  );
  if (payloadBuf.length > MAX_NBVAULT_BUNDLE_BYTES) {
    payloadBuf.fill(0);
    throw new NbVaultValidationError('Vault export exceeds maximum bundle size');
  }

  const salt = randomBytes(NBVAULT_SALT_BYTES);
  const iv = randomBytes(NBVAULT_IV_BYTES);
  const saltB64 = salt.toString('base64');
  const ivB64 = iv.toString('base64');
  const aad = buildNbVaultAad({
    version: NBVAULT_VERSION,
    kdf: NBVAULT_KDF,
    kdf_params: kdfParams,
    cipher: NBVAULT_CIPHER,
    salt_b64: saltB64,
    iv_b64: ivB64,
  });

  const key = await deriveScryptKeyAsync(validPassphrase, salt, kdfParams);
  try {
    const cipher = createCipheriv(NBVAULT_CIPHER, key, iv, { authTagLength: NBVAULT_AUTH_TAG_BYTES });
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(payloadBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const bundle: NbVaultBundle = {
      format: NBVAULT_FORMAT,
      version: NBVAULT_VERSION,
      kdf: NBVAULT_KDF,
      kdf_params: kdfParams,
      cipher: NBVAULT_CIPHER,
      salt_b64: saltB64,
      iv_b64: ivB64,
      auth_tag_b64: authTag.toString('base64'),
      ciphertext_b64: encrypted.toString('base64'),
    };
    if (Buffer.byteLength(JSON.stringify(bundle), 'utf8') > MAX_NBVAULT_BUNDLE_BYTES) {
      throw new NbVaultValidationError('Vault export exceeds maximum bundle size');
    }
    return bundle;
  } finally {
    key.fill(0);
    payloadBuf.fill(0);
  }
}

/**
 * Unseals and validates a `.nbvault` v1 JSON bundle using async scrypt.
 * Fails closed on size cap violation, schema mismatch, tampered header/AAD, tampered authTag,
 * tampered ciphertext, or wrong passphrase.
 */
export async function unsealNbVaultBundle(rawBundle: unknown, passphrase: string): Promise<UnsealedNbVaultPayload> {
  const validPassphrase = validatePassphrase(passphrase);

  let candidate: unknown = rawBundle;
  if (typeof rawBundle === 'string') {
    if (Buffer.byteLength(rawBundle, 'utf8') > MAX_NBVAULT_BUNDLE_BYTES) {
      throw new NbVaultValidationError('Vault bundle exceeds maximum allowed size');
    }
    try {
      candidate = JSON.parse(rawBundle);
    } catch {
      throw new NbVaultValidationError('Vault bundle must be valid JSON');
    }
  } else if (rawBundle !== null && typeof rawBundle === 'object') {
    const serializedLen = Buffer.byteLength(JSON.stringify(rawBundle), 'utf8');
    if (serializedLen > MAX_NBVAULT_BUNDLE_BYTES) {
      throw new NbVaultValidationError('Vault bundle exceeds maximum allowed size');
    }
  } else {
    throw new NbVaultValidationError('Vault bundle must be a JSON object or string');
  }

  const parsed = NbVaultBundleSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new NbVaultValidationError(
      first ? `Invalid .nbvault bundle (${first.path.join('.') || 'root'}): ${first.message}` : 'Invalid .nbvault bundle',
    );
  }
  const bundle = parsed.data;

  const salt = decodeStrictBase64(bundle.salt_b64, 'salt_b64', NBVAULT_SALT_BYTES, NBVAULT_SALT_BYTES);
  const iv = decodeStrictBase64(bundle.iv_b64, 'iv_b64', NBVAULT_IV_BYTES, NBVAULT_IV_BYTES);
  const authTag = decodeStrictBase64(bundle.auth_tag_b64, 'auth_tag_b64', NBVAULT_AUTH_TAG_BYTES, NBVAULT_AUTH_TAG_BYTES);
  const ciphertext = decodeStrictBase64(bundle.ciphertext_b64, 'ciphertext_b64', 1, MAX_NBVAULT_BUNDLE_BYTES);

  const aad = buildNbVaultAad({
    version: bundle.version,
    kdf: bundle.kdf,
    kdf_params: bundle.kdf_params,
    cipher: bundle.cipher,
    salt_b64: bundle.salt_b64,
    iv_b64: bundle.iv_b64,
  });

  const key = await deriveScryptKeyAsync(validPassphrase, salt, bundle.kdf_params);

  let plaintextBuf: Buffer;
  try {
    const decipher = createDecipheriv(NBVAULT_CIPHER, key, iv, { authTagLength: NBVAULT_AUTH_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plaintextBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new NbVaultCryptoError();
  } finally {
    key.fill(0);
  }

  let decodedJson: unknown;
  try {
    decodedJson = JSON.parse(plaintextBuf.toString('utf8'));
  } catch {
    throw new NbVaultCryptoError('Corrupted .nbvault payload');
  } finally {
    plaintextBuf.fill(0);
  }

  const payloadParsed = NbVaultPayloadSchema.safeParse(decodedJson);
  if (!payloadParsed.success) {
    throw new NbVaultValidationError('Decrypted .nbvault payload failed schema validation');
  }
  const payload = payloadParsed.data;
  if (payload.item_count !== payload.items.length) {
    throw new NbVaultValidationError('Decrypted .nbvault item_count mismatch');
  }

  return {
    exported_at: payload.exported_at,
    items: payload.items.map((item) => validateVaultEnvelope(item)),
  };
}
