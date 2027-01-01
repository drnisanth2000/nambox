// C5, per-tenant RLS storage for exact AI requests and answers.
// Ordinary mail exchanges store the coded request and coded answer in `records` (`kind = 'ai_exchange'`).
// Patient mail (`phi = true`) exchanges are sealed with AES-256-GCM using the A6 Keyring before
// storage so plaintext never touches the database.
// No lasting code map: nothing stored here ever maps a code to a real name.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { createRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { Keyring } from '../../secrets/keyring.js';

const EXCHANGE_KIND = 'ai_exchange';
const SYSTEM = { id: null, kind: 'system' } as const;

export interface AiExchangeInput {
  mailId: string;
  model: string;
  sent: string;
  answer: string;
  phi: boolean;
}

export interface StoredAiExchange {
  id: string;
  mailId: string;
  model: string;
  sent: string;
  answer: string;
  phi: boolean;
}

interface SealedBlob {
  key_version: number;
  nonce: string;
  ciphertext: string;
  auth_tag: string;
}

function aad(tenantId: string, mailId: string, keyVersion: number): Buffer {
  return Buffer.from(`nambox:ai_exchange:${tenantId}:${mailId}:v${keyVersion}`, 'utf8');
}

export class AiExchangeStore {
  constructor(private readonly o: { sql: Sql; tenantId: string; keyring?: Keyring }) {}

  /** Stores the exact coded request and answer per tenant under RLS. Encrypts when `phi` is true. */
  async save(input: AiExchangeInput): Promise<string> {
    let content: VersionContent;
    if (input.phi) {
      if (!this.o.keyring) {
        throw new Error('Keyring is required to store encrypted patient AI exchanges');
      }
      const sealed = this.seal(input.mailId, JSON.stringify({ sent: input.sent, answer: input.answer }));
      content = {
        fields: {
          title: 'Encrypted AI exchange (patient)',
          mail_id: input.mailId,
          model: input.model,
          phi: true,
          sealed: sealed as unknown as Record<string, string | number>,
        },
        body: '',
        attachments: [],
        trashed: false,
      };
    } else {
      content = {
        fields: {
          title: 'AI exchange',
          mail_id: input.mailId,
          model: input.model,
          phi: false,
          sent: input.sent,
          answer: input.answer,
        },
        body: '',
        attachments: [],
        trashed: false,
      };
    }
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const { recordId } = await createRecord(tx, this.o.tenantId, {
        kind: EXCHANGE_KIND,
        content,
        actor: SYSTEM,
        source: 'system',
        action: 'ai.exchange',
      });
      return recordId;
    });
  }

  /** Reads back a stored exchange, decrypting if it was sealed as patient (`phi`). */
  async get(id: string): Promise<StoredAiExchange | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<{ id: string; fields: Record<string, unknown> }[]>`
        SELECT r.id, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.id = ${id} AND r.kind = ${EXCHANGE_KIND}`;
      if (!row) return null;
      const f = row.fields;
      const mailId = String(f.mail_id);
      const model = String(f.model);
      const phi = f.phi === true;
      if (phi) {
        const plain = JSON.parse(this.open(mailId, f.sealed as SealedBlob)) as { sent: string; answer: string };
        return { id: row.id, mailId, model, sent: plain.sent, answer: plain.answer, phi: true };
      }
      return { id: row.id, mailId, model, sent: String(f.sent ?? ''), answer: String(f.answer ?? ''), phi: false };
    });
  }

  private seal(mailId: string, plaintext: string): SealedBlob {
    const version = this.o.keyring!.currentVersion;
    const key = this.o.keyring!.key(version);
    if (!key) throw new Error('Active encryption key is unavailable');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(this.o.tenantId, mailId, version));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      key_version: version,
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      auth_tag: cipher.getAuthTag().toString('base64'),
    };
  }

  private open(mailId: string, blob: SealedBlob): string {
    if (!this.o.keyring) throw new Error('Keyring is required to open encrypted patient AI exchanges');
    const key = this.o.keyring.key(blob.key_version);
    if (!key) throw new Error('Encryption key version not found');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(blob.nonce, 'base64'), { authTagLength: 16 });
    decipher.setAAD(aad(this.o.tenantId, mailId, blob.key_version));
    decipher.setAuthTag(Buffer.from(blob.auth_tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(blob.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  }
}
