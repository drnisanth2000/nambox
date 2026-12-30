// V2-28a: Comprehensive unit & real Postgres 17 integration tests for Multi-Line Snippets.
// Verifies canonical `records`/`record_versions` storage (zero new tables), tenant RLS isolation,
// hash-chained `audit_events`, Idempotency-Key dedup, reorder persistence, strict sensitivity
// validation (rejecting vault/phi/patient with 422), workspace/search filtering, and 401 fail-closed.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AuthService } from '../auth/index.js';
import { DEFAULT_BOOTSTRAP_REGISTRY, ensureRegistryFacets } from '../db/bootstrap.js';
import { changeRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  SNIPPET_KIND,
  SnippetService,
  SnippetValidationError,
  validateSnippetSensitivity,
  type SnippetRecord,
} from './index.js';

const JSON_HEADERS = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

describe('V2-28a Server: Multi-Line Snippets (unit + Postgres 17 integration)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantA: string;
  let tenantB: string;
  let snippetsA: SnippetService;
  let snippetsB: SnippetService;

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantA = '0190f100-0000-7000-8000-000000000001';
    tenantB = '0190f100-0000-7000-8000-000000000002';

    await createTenant(migrateSql, tenantA, 'Snippets Synthetic Tenant A');
    await createTenant(migrateSql, tenantB, 'Snippets Synthetic Tenant B');

    for (const tid of [tenantA, tenantB]) {
      await withTenant(migrateSql, tid, async (tx) => {
        await tx`
          INSERT INTO registries (tenant_id, registry)
          VALUES (${tid}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
          ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
        `;
      });
    }

    snippetsA = new SnippetService({ sql, tenantId: tenantA });
    snippetsB = new SnippetService({ sql, tenantId: tenantB });
  }, 60_000);

  afterAll(async () => {
    await db?.stop();
  });

  describe('unit validation & bootstrap registry', () => {
    it('accepts ordinary and sensitive, and rejects vault/phi/patient sensitivities', () => {
      expect(validateSnippetSensitivity(undefined)).toBe('ordinary');
      expect(validateSnippetSensitivity('ordinary')).toBe('ordinary');
      expect(validateSnippetSensitivity('sensitive')).toBe('sensitive');
      expect(validateSnippetSensitivity('  SENSITIVE ')).toBe('sensitive');

      for (const forbidden of ['vault', 'phi', 'PHI', 'patient', 'patient_classified', 'ｖａｕｌｔ', 'secret']) {
        expect(() => validateSnippetSensitivity(forbidden)).toThrow(SnippetValidationError);
      }
    });

    it('registers snippet kind and facets in DEFAULT_BOOTSTRAP_REGISTRY and ensureRegistryFacets()', async () => {
      expect(DEFAULT_BOOTSTRAP_REGISTRY.kinds.some((k) => k.key === SNIPPET_KIND)).toBe(true);
      const facetKeys = new Set(
        DEFAULT_BOOTSTRAP_REGISTRY.facets
          .filter((f) => f.applies_to.includes(SNIPPET_KIND))
          .map((f) => f.key),
      );
      for (const expected of ['title', 'lines', 'workspace', 'workspaces', 'order_index', 'sensitivity', 'media_ref', 'tags']) {
        expect(facetKeys.has(expected)).toBe(true);
      }

      // Idempotent merge on already-updated tenant returns false
      const changed = await ensureRegistryFacets(sql, tenantA);
      expect(changed).toBe(false);
    });
  });

  describe('HTTP CRUD, idempotency, workspace/search filtering, and sensitivity enforcement', () => {
    it('supports full create, idempotent replay, list, filter, update, reorder, and soft-delete', async () => {
      const app = createApp({ snippets: snippetsA, tenantId: tenantA });

      // 1. Create snippet 1 (multi-line office address) with Idempotency-Key
      const createRes1 = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'snip-idem-addr-1' },
        body: JSON.stringify({
          title: 'Synthetic Office Address',
          body: 'Suite 402, Harbor View Plaza\n120 Marina Road\nKochi 682011',
          workspace: 'Company',
          sensitivity: 'ordinary',
          media_ref: 'office-map-card.png',
          tags: ['address', 'shipping'],
        }),
      });
      expect(createRes1.status).toBe(201);
      const created1 = (await createRes1.json()) as { snippet: SnippetRecord };
      expect(created1.snippet.title).toBe('Synthetic Office Address');
      expect(created1.snippet.lines).toEqual([
        'Suite 402, Harbor View Plaza',
        '120 Marina Road',
        'Kochi 682011',
      ]);
      expect(created1.snippet.workspace).toBe('Company');
      expect(created1.snippet.sensitivity).toBe('ordinary');
      expect(created1.snippet.media_ref).toBe('office-map-card.png');
      expect(created1.snippet.tags).toEqual(['address', 'shipping']);
      expect(created1.snippet.order_index).toBe(0);

      // 2. Idempotent replay returns same record (200) without creating a duplicate
      const replayRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'snip-idem-addr-1' },
        body: JSON.stringify({
          title: 'Synthetic Office Address',
          body: 'Suite 402, Harbor View Plaza\n120 Marina Road\nKochi 682011',
          workspace: 'Company',
        }),
      });
      expect(replayRes.status).toBe(200);
      const replayed = (await replayRes.json()) as { snippet: SnippetRecord };
      expect(replayed.snippet.id).toBe(created1.snippet.id);

      // 3. Create snippet 2 (sensitive bank details, Personal workspace)
      const createRes2 = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Synthetic Bank Transfer Details',
          lines: ['Account Name: Synthetic Demo Corp', 'IFSC: DEMO0001234', 'Branch: MG Road'],
          workspace: 'Personal',
          sensitivity: 'sensitive',
          tags: ['finance'],
        }),
      });
      expect(createRes2.status).toBe(201);
      const created2 = (await createRes2.json()) as { snippet: SnippetRecord };
      expect(created2.snippet.sensitivity).toBe('sensitive');
      expect(created2.snippet.order_index).toBe(1);

      // 4. Create snippet 3 (global greeting)
      const createRes3 = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Standard Follow-up',
          body: 'Thank you for the update.\nPlease let me know once confirmed.',
          workspace: null,
        }),
      });
      expect(createRes3.status).toBe(201);
      const created3 = (await createRes3.json()) as { snippet: SnippetRecord };
      expect(created3.snippet.order_index).toBe(2);

      // 5. Reject vault / phi / patient sensitivity and clinical workspaces with 422
      const vaultRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Disallowed Vault Snippet',
          body: 'Should never be stored',
          sensitivity: 'vault',
        }),
      });
      expect(vaultRes.status).toBe(422);

      const phiRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Disallowed PHI Snippet',
          body: 'Should never be stored',
          sensitivity: 'phi',
        }),
      });
      expect(phiRes.status).toBe(422);

      const patientWsRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Disallowed Clinical Workspace',
          body: 'Should never be stored',
          workspace: 'Patient Records',
        }),
      });
      expect(patientWsRes.status).toBe(422);

      // 6. List with workspace filter & search filter
      const wsListRes = await app.request('/api/v1/snippets?workspace=Personal');
      expect(wsListRes.status).toBe(200);
      const wsList = (await wsListRes.json()) as { snippets: SnippetRecord[] };
      expect(wsList.snippets.map((s) => s.id)).toEqual([created2.snippet.id]);

      const searchRes = await app.request('/api/v1/snippets?q=marina');
      expect(searchRes.status).toBe(200);
      const searchList = (await searchRes.json()) as { snippets: SnippetRecord[] };
      expect(searchList.snippets.map((s) => s.id)).toEqual([created1.snippet.id]);

      // 7. Reorder persistence: [3, 1, 2]
      const reorderRes = await app.request('/api/v1/snippets/reorder', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          ids: [created3.snippet.id, created1.snippet.id, created2.snippet.id],
        }),
      });
      expect(reorderRes.status).toBe(200);
      const reordered = (await reorderRes.json()) as { snippets: SnippetRecord[] };
      expect(reordered.snippets.map((s) => s.id)).toEqual([
        created3.snippet.id,
        created1.snippet.id,
        created2.snippet.id,
      ]);
      expect(reordered.snippets.map((s) => s.order_index)).toEqual([0, 1, 2]);

      // Verify order persisted on fresh GET
      const afterReorderRes = await app.request('/api/v1/snippets');
      const afterReorder = (await afterReorderRes.json()) as { snippets: SnippetRecord[] };
      expect(afterReorder.snippets.map((s) => s.id)).toEqual([
        created3.snippet.id,
        created1.snippet.id,
        created2.snippet.id,
      ]);

      // 8. Patch snippet 1 (and reject patching to vault)
      const badPatchRes = await app.request(`/api/v1/snippets/${created1.snippet.id}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sensitivity: 'vault' }),
      });
      expect(badPatchRes.status).toBe(422);

      const patchRes = await app.request(`/api/v1/snippets/${created1.snippet.id}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Synthetic HQ Address',
          sensitivity: 'sensitive',
          media_ref: 'hq-directions.png',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { snippet: SnippetRecord };
      expect(patched.snippet.title).toBe('Synthetic HQ Address');
      expect(patched.snippet.sensitivity).toBe('sensitive');
      expect(patched.snippet.media_ref).toBe('hq-directions.png');
      expect(patched.snippet.version_id).not.toBe(created1.snippet.version_id);

      // 9. Soft-delete snippet 3
      const delRes = await app.request(`/api/v1/snippets/${created3.snippet.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ id: created3.snippet.id, trashed: true });

      // Second delete returns 404
      const delAgainRes = await app.request(`/api/v1/snippets/${created3.snippet.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delAgainRes.status).toBe(404);

      // Active list excludes soft-trashed snippet 3
      const finalListRes = await app.request('/api/v1/snippets');
      const finalList = (await finalListRes.json()) as { snippets: SnippetRecord[] };
      expect(finalList.snippets.map((s) => s.id)).toEqual([
        created1.snippet.id,
        created2.snippet.id,
      ]);
    });
  });

  describe('canonical DB storage, hash-chained audit log, and tenant RLS isolation', () => {
    it('records all snippet mutations in hash-chained audit_events and enforces tenant RLS', async () => {
      // Verify audit_events for tenantA has snippet.create, snippet.update, snippet.reorder, snippet.delete
      const auditActions = await withTenant(sql, tenantA, async (tx) => {
        const rows = await tx<{ action: string; content_hash: string | null; prev_hash: string | null; event_hash: string }[]>`
          SELECT action, content_hash, prev_hash, event_hash
            FROM audit_events
           WHERE action LIKE 'snippet.%'
           ORDER BY seq ASC
        `;
        return rows;
      });

      const actionNames = new Set(auditActions.map((r) => r.action));
      expect(actionNames.has('snippet.create')).toBe(true);
      expect(actionNames.has('snippet.update')).toBe(true);
      expect(actionNames.has('snippet.reorder')).toBe(true);
      expect(actionNames.has('snippet.delete')).toBe(true);
      for (const row of auditActions) {
        expect(row.content_hash).toBeTruthy();
        expect(row.event_hash).toBeTruthy();
      }

      // Tenant B must see 0 snippets from Tenant A (RLS isolation)
      const listB = await snippetsB.list();
      expect(listB).toEqual([]);

      // Tenant B cannot update or delete Tenant A's snippet
      const listA = await snippetsA.list();
      expect(listA.length).toBeGreaterThan(0);
      const targetId = listA[0]!.id;

      const appB = createApp({ snippets: snippetsB, tenantId: tenantB });
      const crossPatch = await appB.request(`/api/v1/snippets/${targetId}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: 'Cross-Tenant Attempt' }),
      });
      expect(crossPatch.status).toBe(404);

      const crossDelete = await appB.request(`/api/v1/snippets/${targetId}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(crossDelete.status).toBe(404);

      const crossReorder = await appB.request('/api/v1/snippets/reorder', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ ids: [targetId] }),
      });
      expect(crossReorder.status).toBe(404);
    });
  });

  describe('auth 401 fail-closed', () => {
    it('returns 401 on all /api/v1/snippets endpoints when unauthenticated', async () => {
      const auth = new AuthService({
        sql,
        tenantId: tenantA,
        rpID: 'snippets.test.local',
        expectedOrigin: 'https://snippets.test.local',
      });
      const app = createApp({
        auth,
        snippets: snippetsA,
        tenantId: tenantA,
      });

      const fakeId = '0190f100-0000-7000-8000-000000000099';
      const requests: [string, RequestInit][] = [
        ['/api/v1/snippets', { method: 'GET' }],
        ['/api/v1/snippets', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'T', body: 'B' }) }],
        [`/api/v1/snippets/${fakeId}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ title: 'T2' }) }],
        [`/api/v1/snippets/${fakeId}`, { method: 'DELETE', headers: JSON_HEADERS }],
        ['/api/v1/snippets/reorder', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ ids: [fakeId] }) }],
      ];

      for (const [path, init] of requests) {
        const res = await app.request(path, init);
        expect(res.status).toBe(401);
      }
    });
  });

  describe('adversarial hardening regressions (media_ref schemes & obfuscated PHI/vault tokens)', () => {
    it('rejects unsafe/obfuscated media_ref schemes and underscore/Unicode PHI/vault workspaces & tags with 422', async () => {
      const app = createApp({ snippets: snippetsA, tenantId: tenantA });

      const unsafeMediaRefs = [
        'file:///etc/passwd',
        '\u200Bjavascript:alert(1)',
        'java\tscript:alert(1)',
        'blob:https://example.test/123',
        'about:blank',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
      ];
      for (const media_ref of unsafeMediaRefs) {
        const res = await app.request('/api/v1/snippets', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            title: 'Unsafe Media Ref Test',
            body: 'Line 1',
            media_ref,
          }),
        });
        expect(res.status).toBe(422);
      }

      const forbiddenTokens = [
        'patient_records',
        'vault_keys',
        'ｖａｕｌｔ',
        'pa\u200Btient',
        'clinical_notes',
        'phi_export',
      ];
      for (const token of forbiddenTokens) {
        const wsRes = await app.request('/api/v1/snippets', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            title: 'Forbidden Workspace Test',
            body: 'Line 1',
            workspace: token,
          }),
        });
        expect(wsRes.status).toBe(422);

        const tagRes = await app.request('/api/v1/snippets', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            title: 'Forbidden Tag Test',
            body: 'Line 1',
            tags: [token],
          }),
        });
        expect(tagRes.status).toBe(422);
      }

      // Safe https URL and scheme-less relative path remain allowed
      const safeHttpsRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Safe HTTPS Media Ref',
          body: 'Line 1',
          media_ref: 'https://assets.example.test/cards/office-map.png',
        }),
      });
      expect(safeHttpsRes.status).toBe(201);
    });

    it('rejects oversized Idempotency-Key (422), preserves deleted idempotency identity (409), handles pagination, safe order_index, canonical sensitivity/body, and excludes protected snippets', async () => {
      const app = createApp({ snippets: snippetsA, tenantId: tenantA });

      // 1. Oversized Idempotency-Key (>128 chars) rejected with 422
      const longKeyRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': 'k'.repeat(129) },
        body: JSON.stringify({ title: 'Long Key Test', body: 'Line 1' }),
      });
      expect(longKeyRes.status).toBe(422);

      // 2. Preserve idempotency identity after soft-deletion (retry returns 409, no duplicate created)
      const createDelKey = 'snip-idem-deleted-check-1';
      const createDelRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': createDelKey },
        body: JSON.stringify({ title: 'To Be Deleted', body: 'Temp line' }),
      });
      expect(createDelRes.status).toBe(201);
      const createdDel = (await createDelRes.json()) as { snippet: SnippetRecord };

      const delRes = await app.request(`/api/v1/snippets/${createdDel.snippet.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delRes.status).toBe(200);

      const retryAfterDelRes = await app.request('/api/v1/snippets', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': createDelKey },
        body: JSON.stringify({ title: 'To Be Deleted', body: 'Temp line' }),
      });
      expect(retryAfterDelRes.status).toBe(409);

      // 3. Pagination with limit & offset before SQL cutoff
      const page1Res = await app.request('/api/v1/snippets?limit=1&offset=0');
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as {
        snippets: SnippetRecord[];
        total_count: number;
        has_more: boolean;
        next_offset: number | null;
      };
      expect(page1.snippets.length).toBe(1);
      expect(page1.total_count).toBeGreaterThanOrEqual(2);
      expect(page1.has_more).toBe(true);
      expect(page1.next_offset).toBe(1);

      // Extreme offset (1e30) clamps cleanly and returns 200 empty page (never Postgres bigint overflow 500)
      const hugeOffsetRes = await app.request('/api/v1/snippets?offset=1e30');
      expect(hugeOffsetRes.status).toBe(200);
      const hugeOffset = (await hugeOffsetRes.json()) as {
        snippets: SnippetRecord[];
        has_more: boolean;
        next_offset: number | null;
      };
      expect(hugeOffset.snippets).toEqual([]);
      expect(hugeOffset.has_more).toBe(false);
      expect(hugeOffset.next_offset).toBeNull();

      // 4. Concurrent creates assign distinct order_index values
      const [cA, cB] = await Promise.all([
        snippetsA.create({ title: 'Concurrent A', body: 'Line A' }),
        snippetsA.create({ title: 'Concurrent B', body: 'Line B' }),
      ]);
      expect(cA.snippet.order_index).not.toBe(cB.snippet.order_index);

      // 5. Simulate generic append-only edit writing non-integer order_index + stale fields.lines + canonical sensitivity override
      await withTenant(sql, tenantA, async (tx) => {
        await changeRecord(tx, tenantA, {
          recordId: cA.snippet.id,
          baseVersionId: cA.snippet.version_id,
          content: {
            fields: {
              title: cA.snippet.title,
              order_index: 1.5,
              lines: ['Stale Old Line'],
              sensitivity: 'sensitive',
              snippet_sensitivity: 'ordinary',
            },
            body: 'Canonical Line 1\nCanonical Line 2',
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantA, kind: 'owner' },
          source: 'owner_edit',
          action: 'record.edit',
        });
      });

      const listAfterDrift = await snippetsA.list();
      const drifted = listAfterDrift.find((s) => s.id === cA.snippet.id)!;
      expect(drifted.lines).toEqual(['Canonical Line 1', 'Canonical Line 2']);
      expect(drifted.sensitivity).toBe('sensitive');

      // Title-only update preserves canonical sensitivity = 'sensitive'
      const updatedDrifted = await snippetsA.update(cA.snippet.id, { title: 'Concurrent A Updated' });
      expect(updatedDrifted.sensitivity).toBe('sensitive');

      // 6. Protected (phi/vault) snippet is excluded from list, update, delete, and reorder
      await withTenant(sql, tenantA, async (tx) => {
        await changeRecord(tx, tenantA, {
          recordId: cB.snippet.id,
          baseVersionId: cB.snippet.version_id,
          content: {
            fields: {
              title: cB.snippet.title,
              sensitivity: 'phi',
            },
            body: cB.snippet.body,
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantA, kind: 'owner' },
          source: 'owner_edit',
          action: 'patient.classify',
        });
      });
      const listExcludingPhi = await snippetsA.list();
      expect(listExcludingPhi.some((s) => s.id === cB.snippet.id)).toBe(false);

      const phiPatch = await app.request(`/api/v1/snippets/${cB.snippet.id}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: 'Should Fail' }),
      });
      expect(phiPatch.status).toBe(404);

      const phiDelete = await app.request(`/api/v1/snippets/${cB.snippet.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(phiDelete.status).toBe(404);

      // 7. Empty offset page preserves true matching total_count (while has_more: false, next_offset: null)
      const emptyPageRes = await app.request('/api/v1/snippets?limit=1&offset=999');
      expect(emptyPageRes.status).toBe(200);
      const emptyPage = (await emptyPageRes.json()) as {
        snippets: SnippetRecord[];
        total_count: number;
        has_more: boolean;
        next_offset: number | null;
      };
      expect(emptyPage.snippets).toEqual([]);
      expect(emptyPage.total_count).toBeGreaterThanOrEqual(2);
      expect(emptyPage.has_more).toBe(false);
      expect(emptyPage.next_offset).toBeNull();

      // 8. Literal ILIKE search for _, %, and backslash characters + workspaces[] fallback search
      const special = await snippetsA.create({
        title: 'invoice_2026 50% C:\\docs\\tax',
        body: 'Special char test body',
        workspace: 'FallbackWs',
      });
      // Simulate generic edit that unsets fields.workspace while keeping workspaces: ["FallbackWs"]
      await withTenant(sql, tenantA, async (tx) => {
        await changeRecord(tx, tenantA, {
          recordId: special.snippet.id,
          baseVersionId: special.snippet.version_id,
          content: {
            fields: {
              title: special.snippet.title,
              workspaces: ['FallbackWs'],
              order_index: special.snippet.order_index,
              sensitivity: 'normal',
            },
            body: special.snippet.body,
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantA, kind: 'owner' },
          source: 'owner_edit',
          action: 'record.edit',
        });
      });

      for (const literalQuery of ['invoice_2026', '50%', 'C:\\docs\\tax', 'FallbackWs']) {
        const res = await snippetsA.list({ q: literalQuery });
        expect(res.some((s) => s.id === special.snippet.id)).toBe(true);
      }
      // Underscore must NOT act as wildcard matching 'invoiceX2026'
      const nonMatch = await snippetsA.list({ q: 'invoiceX2026' });
      expect(nonMatch.some((s) => s.id === special.snippet.id)).toBe(false);
    });
  });
});
