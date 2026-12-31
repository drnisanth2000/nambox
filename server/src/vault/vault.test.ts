// V2-28b: Unit & real Postgres 17 integration tests for Zero-Knowledge Encrypted Vault & `.nbvault` v1.
// Proves:
// - `.nbvault` v1 AES-256-GCM + async scrypt round-trip, header-AAD binding, <= 64 MiB DoS cap, fail-closed tamper/wrong-passphrase
// - Canonical `records`/`record_versions` storage (`kind = 'vault_item'`, `sensitivity = 'vault'`, zero new tables)
// - Zero plaintext in `record_versions.fields`, `record_versions.body`, or `audit_events`
// - Strict exclusion from `ServerApi`, `ViewsService`, and canonical SQL views
// - Full history erasure on DELETE (`eraseRecordHistory` wipes all prior `record_versions` ciphertexts)
// - Path-scoped authenticated > 1 MiB body limit for `POST /api/v1/vault/import` (unauthenticated > 1 MiB -> 413)
// - Tenant RLS isolation, Idempotency-Key dedup, `Cache-Control: no-store`, and 401 fail-closed.
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createApp } from '../app.js';
import { AuthService } from '../auth/index.js';
import { DEFAULT_BOOTSTRAP_REGISTRY, ensureRegistryFacets } from '../db/bootstrap.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { INTERNAL_RECORD_KINDS, isInternalRecordKind } from '../records/internalKinds.js';
import { ServerApi } from '../records/ServerApi.js';
import { ViewsService } from '../views/service.js';
import { listen } from '../web/listen.js';
import {
  MAX_NBVAULT_BUNDLE_BYTES,
  NBVAULT_FORMAT,
  NBVAULT_VERSION,
  NbVaultCryptoError,
  NbVaultValidationError,
  VAULT_ITEM_KIND,
  VaultService,
  sealNbVaultBundle,
  unsealNbVaultBundle,
  validateVaultEnvelope,
  type NbVaultBundle,
  type VaultCategory,
  type VaultEnvelopeInput,
  type VaultItemRecord,
} from './index.js';

const JSON_HEADERS = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

/** Simulates browser WebCrypto AES-256-GCM + PBKDF2-SHA256 client-side encryption with synthetic data. */
function encryptClientVaultPayload(
  plaintextObj: { title: string; username?: string; secret: string; notes?: string },
  passphrase: string,
  category: VaultCategory = 'credential',
): VaultEnvelopeInput {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iterations = 100_000;
  const saltB64 = salt.toString('base64');
  const ivB64 = iv.toString('base64');
  const aad = Buffer.from(
    `nambox-vault:v1:AES-256-GCM:PBKDF2-SHA256:${iterations}:${saltB64}:${ivB64}:${category}`,
    'utf8',
  );
  const key = pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(plaintextObj), 'utf8')),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations,
      salt_b64: saltB64,
      iv_b64: ivB64,
      ciphertext_b64: Buffer.concat([ct, tag]).toString('base64'),
      category,
    };
  } finally {
    key.fill(0);
  }
}

describe('V2-28b Server: Zero-Knowledge Encrypted Vault & .nbvault (unit + Postgres 17 RLS)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantA: string;
  let tenantB: string;
  let vaultA: VaultService;
  let vaultB: VaultService;

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantA = '0190f200-0000-7000-8000-000000000001';
    tenantB = '0190f200-0000-7000-8000-000000000002';

    await createTenant(migrateSql, tenantA, 'Vault Synthetic Tenant A');
    await createTenant(migrateSql, tenantB, 'Vault Synthetic Tenant B');

    for (const tid of [tenantA, tenantB]) {
      await withTenant(migrateSql, tid, async (tx) => {
        await tx`
          INSERT INTO registries (tenant_id, registry)
          VALUES (${tid}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
          ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
        `;
      });
    }

    vaultA = new VaultService({ sql, tenantId: tenantA });
    vaultB = new VaultService({ sql, tenantId: tenantB });
  }, 60_000);

  afterAll(async () => {
    await db?.stop();
  });

  describe('.nbvault v1 codec & strict envelope validation', () => {
    it('seals and unseals a portable .nbvault v1 bundle and fails closed on wrong passphrase or tampering', async () => {
      const env1 = encryptClientVaultPayload(
        { title: 'Synthetic Bank Recovery Entry', secret: 'test-vault-recovery-one' },
        'client-vault-pass-01',
        'recovery',
      );
      const env2 = encryptClientVaultPayload(
        { title: 'Synthetic Server Root Note', secret: 'test-vault-note-two' },
        'client-vault-pass-01',
        'note',
      );

      const exportPass = 'export-bundle-passphrase-2026';
      const bundle = await sealNbVaultBundle([env1, env2], exportPass, {
        exportedAt: '2026-12-31T12:00:00.000Z',
      });

      expect(bundle.format).toBe(NBVAULT_FORMAT);
      expect(bundle.version).toBe(NBVAULT_VERSION);
      expect(bundle.kdf).toBe('scrypt');
      expect(bundle.cipher).toBe('aes-256-gcm');
      expect(Buffer.from(bundle.salt_b64, 'base64').length).toBe(32);
      expect(Buffer.from(bundle.iv_b64, 'base64').length).toBe(12);
      expect(Buffer.from(bundle.auth_tag_b64, 'base64').length).toBe(16);
      // Outer bundle must not leak plaintext or passphrase
      const rawJson = JSON.stringify(bundle);
      expect(rawJson).not.toContain('test-vault-recovery-one');
      expect(rawJson).not.toContain(exportPass);

      const unsealed = await unsealNbVaultBundle(bundle, exportPass);
      expect(unsealed.exported_at).toBe('2026-12-31T12:00:00.000Z');
      expect(unsealed.items).toHaveLength(2);
      expect(unsealed.items[0]!.category).toBe('recovery');
      expect(unsealed.items[0]!.ciphertext_b64).toBe(env1.ciphertext_b64);

      // 1. Wrong passphrase fails closed
      await expect(unsealNbVaultBundle(bundle, 'wrong-export-passphrase-9999')).rejects.toThrow(NbVaultCryptoError);

      // 2. Tampered auth_tag fails closed
      const badTag = Buffer.from(bundle.auth_tag_b64, 'base64');
      badTag[0] = badTag[0]! ^ 0xff;
      await expect(
        unsealNbVaultBundle({ ...bundle, auth_tag_b64: badTag.toString('base64') }, exportPass),
      ).rejects.toThrow(NbVaultCryptoError);

      // 3. Tampered ciphertext fails closed
      const badCt = Buffer.from(bundle.ciphertext_b64, 'base64');
      badCt[0] = badCt[0]! ^ 0x01;
      await expect(
        unsealNbVaultBundle({ ...bundle, ciphertext_b64: badCt.toString('base64') }, exportPass),
      ).rejects.toThrow(NbVaultCryptoError);

      // 4. Tampered header parameter (AAD mismatch) fails closed
      await expect(
        unsealNbVaultBundle(
          { ...bundle, kdf_params: { ...bundle.kdf_params, p: 2 } },
          exportPass,
        ),
      ).rejects.toThrow(NbVaultCryptoError);
    });

    it('rejects plaintext fields in envelope, excessive scrypt DoS params, short passphrases, and oversized bundles', async () => {
      const valid = encryptClientVaultPayload(
        { title: 'Synthetic Entry', secret: 'test-vault-value-one' },
        'client-vault-pass-01',
      );
      // Extra plaintext field rejected by .strict()
      expect(() =>
        validateVaultEnvelope({ ...valid, title: 'Leaked Plaintext Title' }),
      ).toThrow(NbVaultValidationError);

      // Short passphrase rejected
      await expect(sealNbVaultBundle([valid], 'short')).rejects.toThrow(NbVaultValidationError);

      // Oversized string bundle rejected before JSON.parse
      const huge = 'x'.repeat(MAX_NBVAULT_BUNDLE_BYTES + 16);
      await expect(unsealNbVaultBundle(huge, 'valid-passphrase-1234')).rejects.toThrow(NbVaultValidationError);

      // DoS scrypt params { N: 131072, r: 16, p: 4 } rejected (> 64 MiB memory cap)
      const bundle = await sealNbVaultBundle([valid], 'valid-passphrase-1234');
      await expect(
        unsealNbVaultBundle(
          { ...bundle, kdf_params: { ...bundle.kdf_params, N: 131_072, r: 16, p: 4 } },
          'valid-passphrase-1234',
        ),
      ).rejects.toThrow(NbVaultValidationError);

      // Also reject N > 65536 even with r=8, p=1
      await expect(
        unsealNbVaultBundle(
          { ...bundle, kdf_params: { ...bundle.kdf_params, N: 131_072, r: 8, p: 1 } },
          'valid-passphrase-1234',
        ),
      ).rejects.toThrow(NbVaultValidationError);
    });

    it('handles multi-megabyte (~3 MiB) .nbvault seal/unseal round-trips without regex stack overflow', async () => {
      // 7 envelopes x 400 KiB ciphertext ~= 2.8 MiB raw -> ~3.8 MiB base64 JSON payload -> ~5 MiB outer base64
      const saltB64 = randomBytes(16).toString('base64');
      const ivB64 = randomBytes(12).toString('base64');
      const chunkBytes = randomBytes(400 * 1024);
      const largeEnvelopes: VaultEnvelopeInput[] = Array.from({ length: 7 }, () => ({
        v: 1,
        alg: 'AES-256-GCM',
        kdf: 'PBKDF2-SHA256',
        iterations: 100_000,
        salt_b64: saltB64,
        iv_b64: ivB64,
        ciphertext_b64: chunkBytes.toString('base64'),
        category: 'document',
      }));
      const bundle = await sealNbVaultBundle(largeEnvelopes, 'large-bundle-passphrase-2026');
      expect(Buffer.byteLength(JSON.stringify(bundle), 'utf8')).toBeGreaterThan(3 * 1024 * 1024);
      const unsealed = await unsealNbVaultBundle(bundle, 'large-bundle-passphrase-2026');
      expect(unsealed.items).toHaveLength(7);
      expect(unsealed.items[0]!.ciphertext_bytes.length).toBe(400 * 1024);
    });

    it('registers vault_item in DEFAULT_BOOTSTRAP_REGISTRY, INTERNAL_RECORD_KINDS, and ensureRegistryFacets()', async () => {
      expect(DEFAULT_BOOTSTRAP_REGISTRY.kinds.some((k) => k.key === VAULT_ITEM_KIND)).toBe(true);
      expect(INTERNAL_RECORD_KINDS.has(VAULT_ITEM_KIND)).toBe(true);
      expect(isInternalRecordKind(VAULT_ITEM_KIND)).toBe(true);

      const changed = await ensureRegistryFacets(sql, tenantA);
      expect(changed).toBe(false);
    });
  });

  describe('HTTP CRUD, zero-knowledge Postgres proof, history erasure, exclusion, RLS, and .nbvault export/import', () => {
    it('stores ZERO plaintext, excludes vault_item from views/APIs, enforces RLS, exports/imports with dedup, and erases all prior versions on DELETE', async () => {
      const app = createApp({ vault: vaultA, tenantId: tenantA });
      const secretTitle = 'Synthetic Harbour Clinic Root Entry';
      const secretValue = 'test-vault-value-one';
      const env1 = encryptClientVaultPayload(
        { title: secretTitle, username: 'synth-admin', secret: secretValue },
        'owner-vault-master-key-2026',
        'credential',
      );

      // 1. Create with Idempotency-Key
      const createRes = await app.request('/api/v1/vault/items', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'vault-idem-1' },
        body: JSON.stringify({ envelope: env1 }),
      });
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get('cache-control')).toBe('no-store');
      const createdBody = (await createRes.json()) as { item: VaultItemRecord };
      expect(createdBody.item.id).toBeTruthy();
      expect(createdBody.item.envelope.category).toBe('credential');
      expect(createdBody.item.envelope.ciphertext_b64).toBe(env1.ciphertext_b64);

      // 2. Idempotent replay returns 200 with same item ID
      const replayRes = await app.request('/api/v1/vault/items', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'vault-idem-1' },
        body: JSON.stringify({ envelope: env1 }),
      });
      expect(replayRes.status).toBe(200);
      const replayBody = (await replayRes.json()) as { item: VaultItemRecord };
      expect(replayBody.item.id).toBe(createdBody.item.id);

      // 3. Direct Postgres inspection: ZERO plaintext anywhere in records, record_versions, or audit_events
      const dbAuditCheck = await withTenant(sql, tenantA, async (tx) => {
        const [ver] = await tx<{
          kind: string;
          sensitivity: string;
          fields: Record<string, unknown>;
          body: string;
          fields_enc: unknown;
          body_enc: Buffer | null;
        }[]>`
          SELECT r.kind, v.sensitivity, v.fields, v.body, v.fields_enc, v.body_enc
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.id = ${createdBody.item.id}
        `;
        const audits = await tx<{ action: string; detail: unknown; reason: string | null }[]>`
          SELECT action, detail, reason
            FROM audit_events
           WHERE record_id = ${createdBody.item.id}
        `;
        const currentViewRow = await tx<{ sensitivity: string; fields: Record<string, unknown>; workspaces: string[] }[]>`
          SELECT sensitivity, fields, workspaces FROM v_current_records WHERE id = ${createdBody.item.id}
        `;
        const lifemapRows = await tx<{ id: string }[]>`
          SELECT id FROM v_lifemap_open_loops WHERE id = ${createdBody.item.id}
          UNION ALL
          SELECT id FROM v_lifemap_money WHERE id = ${createdBody.item.id}
          UNION ALL
          SELECT id FROM v_lifemap_subscriptions WHERE id = ${createdBody.item.id}
          UNION ALL
          SELECT id FROM v_lifemap_deals WHERE id = ${createdBody.item.id}
        `;
        return { ver, audits, currentViewRow, lifemapRows };
      });

      expect(dbAuditCheck.ver).toBeTruthy();
      expect(dbAuditCheck.ver!.kind).toBe(VAULT_ITEM_KIND);
      expect(dbAuditCheck.ver!.sensitivity).toBe('vault');
      expect(dbAuditCheck.ver!.fields).toEqual({});
      expect(dbAuditCheck.ver!.body).toBe('');
      expect(dbAuditCheck.ver!.fields_enc).not.toBeNull();
      expect(dbAuditCheck.ver!.body_enc).not.toBeNull();
      expect(JSON.stringify(dbAuditCheck.ver!.fields_enc)).not.toContain(secretTitle);
      expect(JSON.stringify(dbAuditCheck.ver!.fields_enc)).not.toContain(secretValue);
      expect(dbAuditCheck.ver!.body_enc!.toString('utf8')).not.toContain(secretValue);

      expect(dbAuditCheck.audits.length).toBeGreaterThanOrEqual(1);
      expect(dbAuditCheck.audits[0]!.action).toBe('vault.create');
      const auditSerialized = JSON.stringify(dbAuditCheck.audits);
      expect(auditSerialized).not.toContain(secretTitle);
      expect(auditSerialized).not.toContain(secretValue);

      // Canonical views expose zero plaintext and exclude vault items from LifeMap views
      expect(dbAuditCheck.currentViewRow[0]?.sensitivity).toBe('vault');
      expect(dbAuditCheck.currentViewRow[0]?.fields).toEqual({});
      expect(dbAuditCheck.currentViewRow[0]?.workspaces).toEqual([]);
      expect(dbAuditCheck.lifemapRows).toHaveLength(0);

      // Excluded from ServerApi & ViewsService
      const serverApi = new ServerApi({ sql, tenantId: tenantA, clock: systemClock });
      const queried = await serverApi.queryRecords({ kinds: [VAULT_ITEM_KIND] });
      expect(queried.rows.some((r) => r.id === createdBody.item.id)).toBe(false);
      const slim = await serverApi.queryRecordsSlim({});
      expect(slim.items.some((r) => r.id === createdBody.item.id)).toBe(false);
      const views = new ViewsService({ sql, tenantId: tenantA, clock: systemClock });
      const history = await views.getLifeMapHistory();
      expect(history.items.some((r) => r.id === createdBody.item.id)).toBe(false);

      // 4. Update item with new ciphertext (creates seq 2 so prior seq 1 exists in history)
      const envUpdated = encryptClientVaultPayload(
        { title: secretTitle, secret: 'test-vault-value-two' },
        'owner-vault-master-key-2026',
        'recovery',
      );
      const putRes = await app.request(`/api/v1/vault/items/${createdBody.item.id}`, {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({ envelope: envUpdated }),
      });
      expect(putRes.status).toBe(200);
      expect(putRes.headers.get('cache-control')).toBe('no-store');
      const putBody = (await putRes.json()) as { item: VaultItemRecord };
      expect(putBody.item.envelope.category).toBe('recovery');
      expect(putBody.item.envelope.ciphertext_b64).toBe(envUpdated.ciphertext_b64);

      // 5. Tenant B RLS isolation: cannot list, update, or delete Tenant A's vault item
      const appB = createApp({ vault: vaultB, tenantId: tenantB });
      const listBRes = await appB.request('/api/v1/vault/items');
      expect(listBRes.status).toBe(200);
      const listB = (await listBRes.json()) as { items: VaultItemRecord[] };
      expect(listB.items).toHaveLength(0);

      const updateBRes = await appB.request(`/api/v1/vault/items/${createdBody.item.id}`, {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({ envelope: envUpdated }),
      });
      expect(updateBRes.status).toBe(404);

      const deleteBRes = await appB.request(`/api/v1/vault/items/${createdBody.item.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(deleteBRes.status).toBe(404);

      // 6. Export `.nbvault` from Tenant A and import into Tenant B with dedup
      const exportPass = 'portable-export-pass-2026';
      const exportRes = await app.request('/api/v1/vault/export', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ passphrase: exportPass }),
      });
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('cache-control')).toBe('no-store');
      const exported = (await exportRes.json()) as { bundle: NbVaultBundle; item_count: number };
      expect(exported.item_count).toBe(1);
      expect(exported.bundle.format).toBe('nbvault');

      // Audit event for export must never contain passphrase
      const exportAudits = await withTenant(sql, tenantA, async (tx) =>
        tx<{ action: string; detail: unknown }[]>`
          SELECT action, detail FROM audit_events WHERE action = 'vault.export'
        `,
      );
      expect(exportAudits.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(exportAudits)).not.toContain(exportPass);

      // Wrong passphrase on import fails closed with 400
      const badImportRes = await appB.request('/api/v1/vault/import', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ bundle: exported.bundle, passphrase: 'wrong-passphrase-2026' }),
      });
      expect(badImportRes.status).toBe(400);

      // Valid import into Tenant B
      const importRes1 = await appB.request('/api/v1/vault/import', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ bundle: exported.bundle, passphrase: exportPass }),
      });
      expect(importRes1.status).toBe(200);
      const importBody1 = (await importRes1.json()) as { imported_count: number; skipped_count: number };
      expect(importBody1.imported_count).toBe(1);
      expect(importBody1.skipped_count).toBe(0);

      // Second import deduplicates by ciphertext_sha256
      const importRes2 = await appB.request('/api/v1/vault/import', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ bundle: exported.bundle, passphrase: exportPass }),
      });
      expect(importRes2.status).toBe(200);
      const importBody2 = (await importRes2.json()) as { imported_count: number; skipped_count: number };
      expect(importBody2.imported_count).toBe(0);
      expect(importBody2.skipped_count).toBe(1);

      // 7. Delete wipes ciphertext on latest version AND erases ALL prior record_versions (Finding #1)
      const delRes = await app.request(`/api/v1/vault/items/${createdBody.item.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ id: createdBody.item.id, deleted: true });

      const afterDelete = await withTenant(sql, tenantA, async (tx) => {
        const [currentVer] = await tx<{ id: string; trashed: boolean; body_enc: Buffer | null; fields_enc: Record<string, unknown> }[]>`
          SELECT v.id, v.trashed, v.body_enc, v.fields_enc
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.id = ${createdBody.item.id}
        `;
        const priorVersions = await tx<{
          id: string;
          seq: number;
          body_enc: Buffer | null;
          fields_enc: unknown;
          erased_at: Date | null;
        }[]>`
          SELECT v.id, v.seq, v.body_enc, v.fields_enc, v.erased_at
            FROM record_versions v
           WHERE v.record_id = ${createdBody.item.id}
             AND v.id <> ${currentVer!.id}
        `;
        return { currentVer, priorVersions };
      });
      expect(afterDelete.currentVer?.trashed).toBe(true);
      expect(afterDelete.currentVer?.body_enc).toBeNull();
      expect(afterDelete.currentVer?.fields_enc?.deleted).toBe(true);
      // All prior versions (seq 1 + seq 2) must be erased with NULL body_enc & fields_enc
      expect(afterDelete.priorVersions.length).toBeGreaterThanOrEqual(2);
      for (const prior of afterDelete.priorVersions) {
        expect(prior.erased_at).not.toBeNull();
        expect(prior.body_enc).toBeNull();
        expect(prior.fields_enc).toBeNull();
      }

      const replayAfterDel = await app.request('/api/v1/vault/items', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'vault-idem-1' },
        body: JSON.stringify({ envelope: env1 }),
      });
      expect(replayAfterDel.status).toBe(409);
    });

    it('fails closed with 401 when auth is configured and no session cookie is sent', async () => {
      const auth = new AuthService({
        sql,
        tenantId: tenantA,
        rpID: 'localhost',
        expectedOrigin: 'http://localhost',
      });
      const app = createApp({ auth, vault: vaultA, tenantId: tenantA });
      const res = await app.request('/api/v1/vault/items');
      expect(res.status).toBe(401);
    });

    it('allows authenticated > 1 MiB POST /api/v1/vault/import through HTTP bridge while capping unauthenticated at 1 MiB (413)', async () => {
      const app = createApp({ vault: vaultA, tenantId: tenantA });
      const server = await listen(app, { maxBodyBytes: 1 * 1024 * 1024 });
      try {
        // Build a ~1.1 MiB valid JSON payload (exceeds 1 MiB default limit, under 11 MiB vault import limit)
        const largePadding = 'a'.repeat(1_150_000);
        const payload = JSON.stringify({ bundle: { format: 'nbvault', padding: largePadding }, passphrase: 'export-bundle-passphrase-2026' });

        // Unauthenticated > 1 MiB must be rejected at HTTP bridge with 413
        const unauthRes = await fetch(`${server.url}/api/v1/vault/import`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: payload,
        });
        expect(unauthRes.status).toBe(413);

        // Authenticated (nambox_session cookie present) > 1 MiB passes the HTTP bridge and reaches route validation (422, not 413)
        const authRes = await fetch(`${server.url}/api/v1/vault/import`, {
          method: 'POST',
          headers: { ...JSON_HEADERS, cookie: 'nambox_session=synthetic-session-cookie' },
          body: payload,
        });
        expect(authRes.status).toBe(422);
      } finally {
        await server.close();
      }
    });
  });
});
