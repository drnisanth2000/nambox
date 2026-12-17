// A4: first-run setup persistence, validation, registry sync, audit, and RLS isolation tests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedClock } from '../../../web/src/api/clock.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { FIXTURE_TIME } from '../../../web/src/api/contract-suite/harness.js';
import { ServerApi } from '../records/ServerApi.js';
import { serverHarness } from '../records/serverHarness.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { SetupService } from './SetupService.js';

let db: TestDatabase | undefined;
beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

async function makeSetup() {
  const h = await serverHarness(db!)();
  const tenantId = (h as typeof h & { tenantId: string }).tenantId;
  const setup = new SetupService({ sql: db!.as('nambox_app'), tenantId, clock: h.clock });
  const records = h.api as ServerApi;
  return { setup, records, tenantId, id: h.id };
}

describe('SetupService (A4)', () => {
  it('starts empty and refuses finishSetup until a workspace exists', async () => {
    const { setup } = await makeSetup();
    expect(await setup.getSetup()).toEqual({ done: false, workspaces: [], pdf_folders: [] });
    await expect(setup.finishSetup('fin-1')).rejects.toMatchObject({
      status: 422, code: 'setup_incomplete',
    });
  });

  it('saves workspaces and pdf folders, then finishes and stays done on re-submit', async () => {
    const { setup, records } = await makeSetup();
    const saved = await setup.submitSetup({
      workspaces: [{ name: 'Company', addresses: ['me@company.example.test'] }],
      pdf_folders: [{ path: '[STATEMENTS FOLDER]', keep_years: 2 }],
    }, 'sub-1');
    expect(saved).toEqual({
      done: false,
      workspaces: [{ name: 'Company', addresses: ['me@company.example.test'] }],
      pdf_folders: [{ path: '[STATEMENTS FOLDER]', keep_years: 2 }],
    });

    const finished = await setup.finishSetup('fin-1');
    expect(finished.done).toBe(true);
    expect(await setup.getSetup()).toEqual(finished);

    const updated = await setup.submitSetup({
      workspaces: [{ name: 'Clinic', addresses: ['desk@clinic.example.test'] }],
      pdf_folders: [{ path: '[CLINIC FOLDER]', keep_years: 1 }],
    }, 'sub-2');
    expect(updated.done).toBe(true);
    expect(updated.workspaces[0]!.name).toBe('Clinic');

    const audit = await records.getAudit();
    expect(audit.slice(0, 3).map((e) => e.action)).toEqual(['setup.save', 'setup.finish', 'setup.save']);
  });

  it('validates workspace names, email addresses, folders, and keep_years', async () => {
    const { setup } = await makeSetup();
    const ws = [{ name: 'Company', addresses: [] }];
    const bad = [
      { workspaces: [{ name: '  ', addresses: [] }], pdf_folders: [] },
      { workspaces: [...ws, ...ws], pdf_folders: [] },
      { workspaces: [{ name: 'Company', addresses: ['not-an-email'] }], pdf_folders: [] },
      { workspaces: ws, pdf_folders: [{ path: '/Users/[YOU]/Downloads', keep_years: 1 as const }] },
      { workspaces: ws, pdf_folders: [{ path: '/Users/[YOU]/desktop/bills', keep_years: 1 as const }] },
      { workspaces: ws, pdf_folders: [{ path: '/Users/[YOU]/Documents/../Downloads', keep_years: 1 as const }] },
      { workspaces: ws, pdf_folders: [{ path: '[FOLDER]', keep_years: 3 as unknown as 1 }] },
      { workspaces: ws, pdf_folders: [{ path: '   ', keep_years: 1 as const }] },
    ];
    for (const [i, input] of bad.entries()) {
      await expect(setup.submitSetup(input, `bad-${i}`)).rejects.toMatchObject({
        status: 422, code: 'invalid_params',
      });
    }
  });

  it('replays idempotency keys and detects cross-method key reuse', async () => {
    const { setup, records } = await makeSetup();
    const first = await setup.submitSetup({
      workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }],
      pdf_folders: [],
    }, 'idem-1');
    const replay = await setup.submitSetup({
      workspaces: [{ name: 'Different', addresses: [] }],
      pdf_folders: [],
    }, 'idem-1');
    expect(replay).toEqual(first);
    expect((await records.getAudit()).filter((e) => e.action === 'setup.save')).toHaveLength(1);

    await expect(setup.finishSetup('idem-1')).rejects.toMatchObject({ status: 422, code: 'key_reused' });
    await expect(setup.submitSetup({ workspaces: [], pdf_folders: [] }, '')).rejects.toMatchObject({
      status: 422, code: 'invalid_key',
    });
  });

  it('syncs workspace_tags in registries while keeping tags used by records and pending proposals', async () => {
    const { setup, records, id } = await makeSetup();
    const base = (await records.getRecord(id('mail-2'))).current;
    await records.createProposal({
      origin: 'agent',
      on_behalf_of: 'Inbox helper',
      rationale: 'Tag pending mail',
      items: [{ record_id: id('mail-2'), base_version_id: base.id, set: { workspace_tags: ['Clinic'] } }],
    }, 'prop-1');

    await setup.submitSetup({
      workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }],
      pdf_folders: [],
    }, 'sub-sync');

    const reg = await records.getRegistry();
    const tags = reg.facets.find((f) => f.key === 'workspace_tags')!.options!.map((o) => o.key);
    expect(tags).toContain('Research');
    expect(tags).toContain('Company'); // on mail-1
    expect(tags).toContain('Clinic'); // on pending proposal
  });

  it('isolates setup state between tenants under RLS', async () => {
    const a = await makeSetup();
    await a.setup.submitSetup({
      workspaces: [{ name: 'TenantAOnly', addresses: ['a@example.test'] }],
      pdf_folders: [],
    }, 'a-1');

    const tenantB = '0190f000-0000-7000-8000-0000000000b2';
    await createTenant(db!.as('nambox_migrate'), tenantB, 'Tenant B setup test');
    await withTenant(db!.as('nambox_migrate'), tenantB, (tx) =>
      tx`INSERT INTO registries (tenant_id, registry) VALUES (${tenantB}, '{"kinds":[],"facets":[],"packs":[]}'::jsonb)`);
    const setupB = new SetupService({ sql: db!.as('nambox_app'), tenantId: tenantB, clock: fixedClock(FIXTURE_TIME) });

    expect(await setupB.getSetup()).toEqual({ done: false, workspaces: [], pdf_folders: [] });
    const check = await a.setup.getSetup();
    expect(check.workspaces[0]!.name).toBe('TenantAOnly');
    expect(ApiError).toBeDefined();
  });
});
