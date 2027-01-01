// A6: encrypted secrets (decision 240). Industry-standard sealing: AES-256-GCM with a fresh random
// nonce per write, and the tenant, the secret's name and the key version bound in as additional
// data, so a sealed value copied to another tenant or another name fails to open. Nothing here logs,
// and no error carries a value or a key: only the secret's name.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { appendAuditEvent } from '../db/audit.js';
import type { Actor } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import type { Keyring } from './keyring.js';

const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** A secret that exists but cannot be opened: wrong key, a retired key, or a tampered row. */
export class SecretUnreadable extends Error {
  constructor(readonly secretName: string) {
    super(`The secret "${secretName}" could not be opened`);
    this.name = 'SecretUnreadable';
  }
}

interface SealedRow {
  key_version: number;
  nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
}

export class SecretStore {
  constructor(
    private readonly sql: Sql,
    private readonly keyring: Keyring,
  ) {}

  /** Saves or replaces a secret, and writes an audit event that names it but never holds it. */
  async put(tenantId: string, name: string, value: string, actor: Actor, outerTx?: TransactionSql): Promise<void> {
    checkName(name);
    if (typeof value !== 'string' || value.length === 0) throw new Error(`the secret "${name}" is empty`);
    const sealed = this.#seal(tenantId, name, value);
    const run = async (tx: TransactionSql) => {
      // xmax = 0 only on a fresh insert: this tells save from replace in the same statement, so two
      // saves of a new name at once are logged as one save and one replace.
      const [row] = await tx<{ inserted: boolean }[]>`
        INSERT INTO secrets (tenant_id, name, key_version, nonce, ciphertext, auth_tag)
        VALUES (${tenantId}, ${name}, ${sealed.key_version}, ${sealed.nonce}, ${sealed.ciphertext},
                ${sealed.auth_tag})
        ON CONFLICT (tenant_id, name) DO UPDATE
          SET key_version = EXCLUDED.key_version, nonce = EXCLUDED.nonce,
              ciphertext = EXCLUDED.ciphertext, auth_tag = EXCLUDED.auth_tag, updated_at = now()
        RETURNING (xmax = 0) AS inserted`;
      await audit(tx, tenantId, actor, row!.inserted ? 'secret.save' : 'secret.replace', name);
    };
    if (outerTx) await run(outerTx);
    else await withTenant(this.sql, tenantId, run);
  }

  /** The plain value, or null when no secret has this name. */
  async get(tenantId: string, name: string, outerTx?: TransactionSql): Promise<string | null> {
    checkName(name);
    const run = async (tx: TransactionSql) => {
      const [row] = await tx<SealedRow[]>`
        SELECT key_version, nonce, ciphertext, auth_tag FROM secrets WHERE name = ${name}`;
      return row ? this.#open(tenantId, name, row) : null;
    };
    return outerTx ? run(outerTx) : withTenant(this.sql, tenantId, run);
  }

  /** Removes a secret. Returns false when there was none. */
  async remove(tenantId: string, name: string, actor: Actor, outerTx?: TransactionSql): Promise<boolean> {
    checkName(name);
    const run = async (tx: TransactionSql) => {
      const gone = await tx`DELETE FROM secrets WHERE name = ${name} RETURNING 1`;
      if (gone.length === 0) return false;
      await audit(tx, tenantId, actor, 'secret.remove', name);
      return true;
    };
    return outerTx ? run(outerTx) : withTenant(this.sql, tenantId, run);
  }

  /**
   * Re-seals every secret of a tenant that an older key sealed, with the newest key. Rows sealed by a
   * newer key than this server knows (during a rolling deploy) are left alone, never sealed down. Run after a
   * new key is added and no server that holds only the old key still writes (such a server would seal
   * new rows with the old key again). Once it has run for every tenant, the old key can be retired.
   */
  async reseal(tenantId: string): Promise<number> {
    const current = this.keyring.currentVersion;
    return withTenant(this.sql, tenantId, async (tx) => {
      const rows = await tx<(SealedRow & { name: string })[]>`
        SELECT name, key_version, nonce, ciphertext, auth_tag FROM secrets
         WHERE key_version < ${current} FOR UPDATE`;
      for (const row of rows) {
        const sealed = this.#seal(tenantId, row.name, this.#open(tenantId, row.name, row));
        await tx`
          UPDATE secrets SET key_version = ${sealed.key_version}, nonce = ${sealed.nonce},
                 ciphertext = ${sealed.ciphertext}, auth_tag = ${sealed.auth_tag}, updated_at = now()
           WHERE name = ${row.name}`;
      }
      if (rows.length) {
        await appendAuditEvent(tx, tenantId, {
          actorId: null, actorKind: 'system', action: 'secret.reseal', outcome: 'committed',
          detail: { count: rows.length, key_version: current },
        });
      }
      return rows.length;
    });
  }

  #seal(tenantId: string, name: string, value: string): SealedRow {
    const version = this.keyring.currentVersion;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keyring.key(version)!, nonce);
    cipher.setAAD(additionalData(tenantId, name, version));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return { key_version: version, nonce, ciphertext, auth_tag: cipher.getAuthTag() };
  }

  #open(tenantId: string, name: string, row: SealedRow): string {
    const key = this.keyring.key(row.key_version);
    if (!key) throw new SecretUnreadable(name);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce, { authTagLength: 16 });
      decipher.setAAD(additionalData(tenantId, name, row.key_version));
      decipher.setAuthTag(row.auth_tag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // The library's own error is dropped on purpose, so nothing about the row leaks upward.
      throw new SecretUnreadable(name);
    }
  }
}

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error('a secret name is lowercase letters, digits and _');
}

function additionalData(tenantId: string, name: string, version: number): Buffer {
  return Buffer.from(`nambox-secret|${tenantId}|${name}|${version}`, 'utf8');
}

async function audit(tx: TransactionSql, tenantId: string, actor: Actor, action: string, name: string) {
  await appendAuditEvent(tx, tenantId, {
    actorId: actor.id, actorKind: actor.kind, action, outcome: 'committed', detail: { name },
  });
}
