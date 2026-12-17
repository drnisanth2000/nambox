// The server's harness for the shared contract suite (A3). Each harness is a fresh tenant in one test
// database, seeded with the stand-in's own synthetic fixtures, so both backends start from the same data.
import type { Sql } from 'postgres';
import type { ActionProposal, AuditEvent, NamBoxApi, Proposal, Version } from '../../../web/src/api/contract.js';
import { API_METHODS, WRITE_METHODS } from '../../../web/src/api/contract.js';
import { fixedClock } from '../../../web/src/api/clock.js';
import { NetworkError } from '../../../web/src/api/errors.js';
import { actionHash } from '../../../web/src/api/hash.js';
import { FIXTURE_TIME, type HarnessOptions, type MakeHarness } from '../../../web/src/api/contract-suite/harness.js';
import { buildFixtures } from '../../../web/src/api/standin/fixtures.js';
import { appendAuditEvent } from '../db/audit.js';
import type { Json } from '../db/canonical.js';
import { contentHash } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import type { TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from './ServerApi.js';

let tenants = 0;
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');

/** A harness factory over one test database: one new tenant per call. */
export function serverHarness(db: TestDatabase): MakeHarness {
  return async (opts: HarnessOptions = {}) => {
    tenants += 1;
    const t = tenants;
    const tenantId = `0190e000-0000-7000-8000-${hex(t, 12)}`;
    const clock = fixedClock(FIXTURE_TIME);
    const store = await buildFixtures(clock.now());

    // Fixture names become ids in the same order, so a sort by id gives the same order as the stand-in's.
    const names = [...store.records.keys(), ...store.versions.keys(), ...store.proposals.keys(),
      ...store.actionProposals.keys(), ...store.rules.keys()].sort();
    const ids = new Map<string, string>();
    names.forEach((name, i) => ids.set(name, `${hex(t, 8)}-0000-7000-8000-${hex(i + 1, 12)}`));
    let unknown = names.length;
    const id = (name: string): string => {
      let mapped = ids.get(name);
      if (!mapped) {
        unknown += 1;
        mapped = `${hex(t, 8)}-0000-7000-8000-${hex(unknown + 1000, 12)}`;
        ids.set(name, mapped);
      }
      return mapped;
    };
    const mapValue = (v: unknown): unknown => (typeof v === 'string' && ids.has(v) ? ids.get(v) : v);

    const owner = db.as('nambox_migrate');
    await createTenant(owner, tenantId, `Test tenant ${t}`);
    await withTenant(owner, tenantId, (tx) =>
      tx`INSERT INTO registries (tenant_id, registry) VALUES (${tenantId}, ${JSON.stringify(store.registry)}::text::jsonb)`);

    // Records, one version per transaction: a version must be its record's current one when it commits.
    const stored = new Map<string, { hash: string; kind: string; fields: Version['fields'] }>();
    const versions = [...store.versions.values()].sort((a, b) => a.seq - b.seq);
    for (const v of versions) {
      const rec = store.records.get(v.record_id)!;
      const recordId = id(rec.id);
      const versionId = id(v.id);
      const hash = contentHash(recordId, rec.kind, {
        fields: v.fields as { [key: string]: Json }, body: v.body, attachments: [], trashed: v.trashed,
      });
      stored.set(v.id, { hash, kind: rec.kind, fields: v.fields });
      await withTenant(owner, tenantId, async (tx) => {
        const eventId = await appendAuditEvent(tx, tenantId, {
          actorId: null, actorKind: 'system', outcome: 'committed',
          action: v.source === 'owner_edit' ? 'record.edit' : 'record.seed',
          recordId, versionId, contentHash: hash,
        });
        await tx`
          INSERT INTO record_versions
            (id, record_id, tenant_id, seq, parent_version_id, trashed, fields, body, attachments,
             content_hash, created_at, created_by, source, audit_event_id)
          VALUES
            (${versionId}, ${recordId}, ${tenantId}, ${v.seq}, ${v.parent_version_id ? id(v.parent_version_id) : null},
             ${v.trashed}, ${JSON.stringify(v.fields)}::text::jsonb, ${v.body}, '[]'::jsonb, ${hash},
             ${v.created_at}, null, ${v.source}, ${eventId})`;
        if (v.seq === 1) {
          await tx`INSERT INTO records (id, tenant_id, kind, current_version_id, created_at)
                   VALUES (${recordId}, ${tenantId}, ${rec.kind}, ${versionId}, ${v.created_at})`;
        } else {
          await tx`UPDATE records SET current_version_id = ${versionId} WHERE id = ${recordId}`;
        }
      });
    }

    await withTenant(owner, tenantId, async (tx) => {
      for (const p of store.proposals.values()) {
        const items = p.items.map((item) => {
          const base = item.base_version_id ? stored.get(item.base_version_id) : undefined;
          const recordId = id(item.record_id);
          return {
            ...item,
            record_id: recordId,
            base_version_id: item.base_version_id ? id(item.base_version_id) : null,
            base_content_hash: base ? base.hash : null,
            content_hash: contentHash(recordId, item.kind, {
              fields: item.fields as { [key: string]: Json }, body: item.body, attachments: [], trashed: item.trashed,
            }),
          };
        });
        const row: Proposal = { ...p, id: id(p.id), items };
        await tx`
          INSERT INTO proposals (id, tenant_id, state, origin, on_behalf_of, rationale, expires_at,
                                 created_at, decided_at, owner_note)
          VALUES (${row.id}, ${tenantId}, ${row.state}, ${row.origin}, ${row.on_behalf_of}, ${row.rationale},
                  ${row.expires_at}, ${row.created_at}, ${row.decided_at}, ${row.owner_note})`;
        for (const [position, item] of row.items.entries()) {
          await tx`
            INSERT INTO proposal_items
              (proposal_id, tenant_id, position, record_id, kind, base_version_id, base_content_hash,
               fields, fields_enc, body, attachments, trashed, content_hash, changes)
            VALUES
              (${row.id}, ${tenantId}, ${position}, ${item.record_id}, ${item.kind},
               ${item.base_version_id}, ${item.base_content_hash}, ${JSON.stringify(item.fields)}::text::jsonb,
               null, ${item.body}, '[]'::jsonb, ${item.trashed}, ${item.content_hash},
               ${JSON.stringify(item.changes)}::text::jsonb)`;
        }
      }
      const actions = new Map<string, ActionProposal>();
      for (const a of store.actionProposals.values()) {
        const params = Object.fromEntries(Object.entries(a.params).map(([k, v]) => [k, mapValue(v)]));
        const row: ActionProposal = { ...a, id: id(a.id), params, action_hash: await actionHash(a.action_type, params),
          about_record_id: a.about_record_id ? id(a.about_record_id) : null };
        actions.set(a.id, row);
        await tx`
          INSERT INTO action_proposals (id, tenant_id, action_type, params, action_hash, state, origin, on_behalf_of,
                                        rationale, expires_at, about_record_id, created_at, decided_at, outcome,
                                        receipt, owner_note)
          VALUES (${row.id}, ${tenantId}, ${row.action_type}, ${JSON.stringify(row.params)}::text::jsonb,
                  ${row.action_hash}, ${row.state}, ${row.origin}, ${row.on_behalf_of}, ${row.rationale},
                  ${row.expires_at}, ${row.about_record_id}, ${row.created_at}, ${row.decided_at}, ${row.outcome},
                  ${row.receipt === null ? null : JSON.stringify(row.receipt)}::text::jsonb, ${row.owner_note})`;
      }
      for (const r of store.rules.values()) {
        await tx`
          INSERT INTO rules (id, tenant_id, name, source, enabled, when_clause, then_clause, created_at, updated_at)
          VALUES (${id(r.id)}, ${tenantId}, ${r.name}, ${r.source}, ${r.enabled},
                  ${JSON.stringify(r.when)}::text::jsonb, ${JSON.stringify(r.then)}::text::jsonb,
                  ${r.created_at}, ${r.created_at})`;
      }
      // The fixtures' decision events, oldest first, in the shape ServerApi writes.
      const audit: AuditEvent[] = [...store.audit].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      for (const e of audit) {
        const action = e.action_proposal_id ? actions.get(e.action_proposal_id) : undefined;
        await appendAuditEvent(tx, tenantId, {
          actorId: null, actorKind: 'system', action: e.action, outcome: e.outcome,
          proposalId: e.proposal_id ? id(e.proposal_id) : null,
          recordId: e.record_ids.length === 1 ? id(e.record_ids[0]!) : null,
          contentHash: action ? action.action_hash : e.content_hash, reason: e.reason,
          detail: { contract: true, actor: e.actor, record_ids: e.record_ids.map(id),
            action_proposal_id: action ? action.id : null },
          receipt: (e.receipt ?? null) as Json,
        });
      }
    });

    const server = new ServerApi({ sql: db.as('nambox_app'), tenantId, clock });
    const api = opts.loseResponseAfterWrite ? lossy(server, opts.loseResponseAfterWrite) : server;
    return { api, clock, id, provider: 'server', tenantId };
  };
}

/** A write that succeeded loses its response on the way back, as a dropped connection would. */
function lossy(api: NamBoxApi, lose: (method: string) => boolean): NamBoxApi {
  const writes = new Set<string>(WRITE_METHODS);
  const wrapped = Object.create(api) as Record<string, unknown>;
  for (const name of API_METHODS) {
    const original = (api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!.bind(api);
    wrapped[name] = async (...args: unknown[]) => {
      const result = await original(...args);
      if (writes.has(name) && lose(name)) throw new NetworkError('The response was lost on the way');
      return result;
    };
  }
  return wrapped as unknown as NamBoxApi;
}
