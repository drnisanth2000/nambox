import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { createApp } from '../app.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { INTERNAL_RECORD_KINDS, INTERNAL_RECORD_KINDS_LIST } from '../records/internalKinds.js';
import { ServerApi } from '../records/ServerApi.js';
import {
  ContextCardPiiBlockedError,
  ContextCardValidationError,
  ContextCardsService,
  ContextDiffStateError,
  DEPARTMENT_CONTEXT_CARD_KIND,
  DepartmentContextPhiBlockedError,
  DepartmentContextService,
  RollingContextService,
  computeLineDiff,
  formatEffectiveContextForPrompt,
} from './index.js';

describe('context: Department Context Overlays & Proposal-Gated Update Context? Diffs (V2-38)', () => {
  let db: TestDatabase;
  let appSql: Sql;
  let tenantId: string;
  let workspaceCards: ContextCardsService;
  let deptService: DepartmentContextService;
  let serverApi: ServerApi;

  beforeAll(async () => {
    db = await startTestDatabase();
    appSql = db.as('nambox_app');
    tenantId = '0190e000-0000-7000-8000-00000006b038';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Department Context Tenant');
    workspaceCards = new ContextCardsService({ sql: appSql, tenantId });
    deptService = new DepartmentContextService({ sql: appSql, tenantId });
    serverApi = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('registers department_context_card in INTERNAL_RECORD_KINDS and DEFAULT_BOOTSTRAP_REGISTRY', () => {
    expect(INTERNAL_RECORD_KINDS_LIST).toContain(DEPARTMENT_CONTEXT_CARD_KIND);
    expect(INTERNAL_RECORD_KINDS.has(DEPARTMENT_CONTEXT_CARD_KIND)).toBe(true);
    expect(DEFAULT_BOOTSTRAP_REGISTRY.kinds.some((k) => k.key === DEPARTMENT_CONTEXT_CARD_KIND)).toBe(true);
  });

  it('computes deterministic line-by-line diffs and validates checkActionParams for context.update_diff', () => {
    const diff = computeLineDiff(
      'Routine vendor invoices go to Accounts.\nArchive monthly statements after filing.',
      'Routine vendor invoices go to Accounts.\nEscalate GST notices within 24 hours.\nArchive quarterly statements after filing.',
    );
    expect(diff.removed_lines).toEqual(['Archive monthly statements after filing.']);
    expect(diff.added_lines).toEqual([
      'Escalate GST notices within 24 hours.',
      'Archive quarterly statements after filing.',
    ]);

    expect(() =>
      checkActionParams('context.update_diff', {
        target_kind: 'department',
        workspace_key: 'company',
        title: 'Accounts Dept',
        before_text: 'Old line',
        after_text: 'New line',
        added_lines: ['New line'],
        removed_lines: ['Old line'],
        rationale: 'Updated filing cadence',
      }),
    ).toThrow(ApiError);

    expect(() =>
      checkActionParams('context.update_diff', {
        target_kind: 'workspace',
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Company',
        before_text: 'Old line',
        after_text: 'New line',
        added_lines: ['New line'],
        removed_lines: ['Old line'],
        rationale: 'Should not set department_key on workspace diff',
      }),
    ).toThrow(ApiError);

    expect(() =>
      checkActionParams('context.update_diff', {
        target_kind: 'workspace',
        workspace_key: 'company',
        title: 'Company',
        before_text: 'Same line',
        after_text: 'Same line',
        added_lines: [],
        removed_lines: [],
        rationale: 'No-op diff rejected',
      }),
    ).toThrow(ApiError);

    const valid = checkActionParams('context.update_diff', {
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'accounts',
      title: 'Accounts Dept',
      before_text: 'Old line',
      after_text: 'New line',
      added_lines: ['New line'],
      removed_lines: ['Old line'],
      rationale: 'Updated filing cadence',
    });
    expect(valid.target_kind).toBe('department');
    expect(valid.department_key).toBe('accounts');
  });

  it('saves, lists, updates, lazily resolves, and soft-deletes canonical Department Overlays', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };

    await workspaceCards.saveCard({
      workspace_key: 'company',
      title: 'Company Workspace',
      summary: 'Company workspace handles vendor bills, statutory filings, and operations.',
      pinned_facts: ['GST notices need reply within 24h'],
      actor: owner,
    });

    const created = await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'accounts',
      title: 'Accounts & GST',
      summary: 'Handles vendor invoices, TDS filings, and monthly bank reconciliation.',
      pinned_facts: ['Always verify GSTIN before filing', 'Export CA pack at month end'],
      actor: owner,
    });
    expect(created.workspace_key).toBe('company');
    expect(created.department_key).toBe('accounts');
    expect(created.pinned_facts).toHaveLength(2);

    // Non-owner cannot mutate owner-locked pinned_facts.
    await expect(
      deptService.saveDepartmentOverlay({
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Accounts & GST',
        summary: 'Agent attempting to drop pinned facts.',
        pinned_facts: ['Always verify GSTIN before filing'],
        actor: { id: tenantId, kind: 'agent' },
      }),
    ).rejects.toBeInstanceOf(ContextCardValidationError);

    // Lazy resolution: without department, only workspace card is loaded.
    const wsOnly = await deptService.resolveEffectiveContext('company');
    expect(wsOnly.sources).toEqual(['workspace']);
    expect(wsOnly.workspace_card?.workspace_key).toBe('company');
    expect(wsOnly.department_overlay).toBeNull();
    expect(wsOnly.prompt_block).toContain('[workspace:company]');
    expect(wsOnly.prompt_block).not.toContain('[department:company/accounts]');

    // Lazy resolution: with department, composes Workspace + Department overlay.
    const composed = await deptService.resolveEffectiveContext('company', 'accounts');
    expect(composed.sources).toEqual(['workspace', 'department']);
    expect(composed.department_overlay?.department_key).toBe('accounts');
    expect(composed.prompt_block).toContain('[workspace:company]');
    expect(composed.prompt_block).toContain('[department:company/accounts]');
    expect(composed.prompt_block).toContain('Always verify GSTIN before filing');

    // Prompt sanitizer strips angle brackets and control chars.
    const sanitized = formatEffectiveContextForPrompt(wsOnly.workspace_card, {
      ...created,
      summary: 'Check <script>alert(1)</script>\u0007 invoices',
    });
    expect(sanitized).not.toContain('<');
    expect(sanitized).not.toContain('>');

    // List & filter
    const allOverlays = await deptService.listDepartmentOverlays();
    expect(allOverlays).toHaveLength(1);
    const filtered = await deptService.listDepartmentOverlays('company');
    expect(filtered).toHaveLength(1);
    const otherWs = await deptService.listDepartmentOverlays('education');
    expect(otherWs).toHaveLength(0);

    // Verify canonical storage in records table & exclusion from ServerApi.queryRecordsSlim.
    const rawCount = await withTenant(appSql, tenantId, async (tx) => tx<{ c: number }[]>`
      SELECT count(*)::int AS c FROM records WHERE kind = ${DEPARTMENT_CONTEXT_CARD_KIND}`);
    expect(rawCount[0]?.c).toBe(1);

    const slim = await serverApi.queryRecordsSlim({ limit: 50 });
    expect(slim.items.some((r) => r.kind === DEPARTMENT_CONTEXT_CARD_KIND)).toBe(false);

    // Soft delete
    const deleted = await deptService.deleteDepartmentOverlay('company', 'accounts', owner);
    expect(deleted).toBe(true);
    expect(await deptService.getDepartmentOverlay('company', 'accounts')).toBeNull();
  });

  it('hard-blocks Clinic/Patient/Vault scopes, C3 PII/PHI leaks, and protected source records', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };

    // 1. Blocked workspace / department keys
    for (const [ws, dept] of [
      ['clinic', 'triage'],
      ['company', 'patient_care'],
      ['vault', 'keys'],
      ['company', 'classified'],
    ] as const) {
      await expect(
        deptService.saveDepartmentOverlay({
          workspace_key: ws,
          department_key: dept,
          title: 'Blocked Scope',
          summary: 'Operational summary.',
          pinned_facts: [],
          actor: owner,
        }),
      ).rejects.toBeInstanceOf(DepartmentContextPhiBlockedError);
    }

    // 2. Strict C3 leak check + PHI terms on overlay save
    await expect(
      deptService.saveDepartmentOverlay({
        workspace_key: 'company',
        department_key: 'ops',
        title: 'Ops',
        summary: 'Contact ABCPK1234F or +91 9876543210 for urgent dispatch.',
        pinned_facts: [],
        actor: owner,
      }),
    ).rejects.toBeInstanceOf(ContextCardPiiBlockedError);

    await expect(
      deptService.saveDepartmentOverlay({
        workspace_key: 'company',
        department_key: 'ops',
        title: 'Ops',
        summary: 'Store patient record and prescription notes here.',
        pinned_facts: [],
        actor: owner,
      }),
    ).rejects.toBeInstanceOf(ContextCardPiiBlockedError);

    // 3. Protected source record (sensitivity = 'phi', 'vault', or held) hard-blocked from feeding diffs
    const phiRecordId = await withTenant(appSql, tenantId, async (tx) => {
      const created = await createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Synthetic clinical note',
            sensitivity: 'phi',
            patient_classified: true,
            workspaces: ['Clinic'],
          },
          body: 'Synthetic clinical message',
          attachments: [],
          trashed: false,
        },
        actor: owner,
        source: 'create',
        action: 'record.create',
      });
      return created.recordId;
    });

    await expect(
      deptService.proposeContextDiff({
        target_kind: 'department',
        workspace_key: 'company',
        department_key: 'operations',
        title: 'Company Operations',
        after_text: 'Updated operational summary for vendor dispatch.',
        rationale: 'Derived from a protected record',
        source_record_ids: [phiRecordId],
        actor: owner,
      }),
    ).rejects.toBeInstanceOf(DepartmentContextPhiBlockedError);

    // Verify zero raw PII leaked into audit_events
    const audits = await withTenant(appSql, tenantId, async (tx) => tx<{ action: string; detail: Record<string, unknown> }[]>`
      SELECT action, detail FROM audit_events
      WHERE action IN ('context_overlay.leak_blocked', 'context_overlay.phi_blocked', 'context_diff.phi_blocked')`);
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toMatch(/ABCPK1234F|9876543210|prescription/i);
  });

  it('enforces §11 proposal-gated Update Context? diff workflow (approve, kill switch, hash bind, apply, audit)', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };

    // Seed initial department overlay
    const initial = await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'procurement',
      title: 'Procurement',
      summary: 'Collect two vendor quotes before issuing purchase orders.\nFile signed POs in India FY folder.',
      pinned_facts: ['Never auto-approve POs above INR 50,000'],
      actor: owner,
    });

    // Propose a diff -> creates pending action_proposal, does NOT mutate overlay yet.
    const proposed = await deptService.proposeContextDiff({
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'procurement',
      after_text: 'Collect three vendor quotes before issuing purchase orders.\nFile signed POs in India FY folder.\nTrack delivery receipts weekly.',
      rationale: 'Updated procurement policy to require 3 quotes and weekly delivery tracking',
      actor: { id: tenantId, kind: 'agent' },
      origin: 'agent',
    });

    expect(proposed.proposal.action_type).toBe('context.update_diff');
    expect(proposed.proposal.state).toBe('pending');
    expect(proposed.diff.removed_lines).toEqual(['Collect two vendor quotes before issuing purchase orders.']);
    expect(proposed.diff.added_lines).toEqual([
      'Collect three vendor quotes before issuing purchase orders.',
      'Track delivery receipts weekly.',
    ]);

    // Overlay is UNCHANGED before approval!
    const beforeApply = await deptService.getDepartmentOverlay('company', 'procurement');
    expect(beforeApply?.version_id).toBe(initial.version_id);
    expect(beforeApply?.summary).toContain('two vendor quotes');

    // Attempting to apply before approval fails with 409 proposal_not_approved.
    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: proposed.proposal.id,
        shown_action_hash: proposed.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'proposal_not_approved' });

    // Owner approves the §11 action proposal with its exact hash.
    const approved = await serverApi.approveAction(
      proposed.proposal.id,
      proposed.proposal.action_hash,
      `approve-ctx-diff-${proposed.proposal.id}`,
    );
    expect(approved.state).toBe('approved');
    expect(approved.outcome).toBeNull();

    // Kill switch ON blocks apply with 423 kill_switch.
    await serverApi.setKillSwitch(true, `ks-on-${proposed.proposal.id}`);
    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: proposed.proposal.id,
        shown_action_hash: proposed.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 423, code: 'kill_switch' });
    await serverApi.setKillSwitch(false, `ks-off-${proposed.proposal.id}`);

    // Wrong shown_action_hash fails with 422 hash_mismatch.
    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: proposed.proposal.id,
        shown_action_hash: '0'.repeat(64),
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'hash_mismatch' });

    // Valid apply writes a new immutable record_version, preserves owner-locked pinned_facts, and audits context.diff_apply!
    const applied = await deptService.applyApprovedContextDiff({
      proposal_id: proposed.proposal.id,
      shown_action_hash: proposed.proposal.action_hash,
      actor: owner,
    });
    expect(applied.record_id).toBe(initial.id);
    expect(applied.version_id).not.toBe(initial.version_id);
    expect(applied.target_kind).toBe('department');
    expect(applied.workspace_key).toBe('company');
    expect(applied.department_key).toBe('procurement');

    const updated = await deptService.getDepartmentOverlay('company', 'procurement');
    expect(updated?.version_id).toBe(applied.version_id);
    expect(updated?.summary).toContain('three vendor quotes');
    expect(updated?.pinned_facts).toEqual(['Never auto-approve POs above INR 50,000']);

    // Re-applying fails with 409 already_applied.
    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: proposed.proposal.id,
        shown_action_hash: proposed.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toBeInstanceOf(ContextDiffStateError);

    // Audit event `context.diff_apply` committed!
    const diffAudits = await withTenant(appSql, tenantId, async (tx) => tx<{ action: string; outcome: string }[]>`
      SELECT action, outcome FROM audit_events
      WHERE action = 'context.diff_apply' AND outcome = 'committed'`);
    expect(diffAudits.length).toBeGreaterThanOrEqual(1);
  });

  it('serves Department Context Overlay & Context Diff HTTP endpoints end-to-end', async () => {
    const app = createApp({
      records: serverApi,
      departmentContext: deptService,
      tenantId,
    });

    const sameOriginJson = {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    };

    // PUT /api/v1/context/departments
    const putRes = await app.request('http://localhost/api/v1/context/departments', {
      method: 'PUT',
      headers: sameOriginJson,
      body: JSON.stringify({
        workspace_key: 'home_bills',
        department_key: 'utilities',
        title: 'Home Utilities',
        summary: 'Track electricity, fiber broadband, and water bills monthly.',
        pinned_facts: ['Auto-pay only for fiber broadband'],
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as { workspace_key: string; department_key: string };
    expect(saved.workspace_key).toBe('home_bills');
    expect(saved.department_key).toBe('utilities');

    // GET /api/v1/context/departments?workspace=home_bills
    const listRes = await app.request('http://localhost/api/v1/context/departments?workspace=home_bills');
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { overlays: Array<{ department_key: string }> };
    expect(listed.overlays.map((o) => o.department_key)).toContain('utilities');

    // POST /api/v1/context/diffs/propose
    const proposeRes = await app.request('http://localhost/api/v1/context/diffs/propose', {
      method: 'POST',
      headers: sameOriginJson,
      body: JSON.stringify({
        target_kind: 'department',
        workspace_key: 'home_bills',
        department_key: 'utilities',
        after_text: 'Track electricity, fiber broadband, gas, and water bills monthly.',
        rationale: 'Added piped gas utility tracking',
      }),
    });
    expect(proposeRes.status).toBe(201);
    const proposed = (await proposeRes.json()) as {
      proposal: { id: string; action_hash: string };
      diff: { added_lines: string[]; removed_lines: string[] };
    };
    expect(proposed.diff.added_lines).toHaveLength(1);

    // Approve via §11 action route
    const approveRes = await app.request(`http://localhost/api/v1/actions/${proposed.proposal.id}/approve`, {
      method: 'POST',
      headers: {
        ...sameOriginJson,
        'idempotency-key': `http-approve-${proposed.proposal.id}`,
      },
      body: JSON.stringify({ shown_action_hash: proposed.proposal.action_hash }),
    });
    expect(approveRes.status).toBe(200);

    // Apply via /api/v1/context/diffs/:proposalId/apply
    const applyRes = await app.request(`http://localhost/api/v1/context/diffs/${proposed.proposal.id}/apply`, {
      method: 'POST',
      headers: sameOriginJson,
      body: JSON.stringify({ shown_action_hash: proposed.proposal.action_hash }),
    });
    expect(applyRes.status).toBe(200);
    const applied = (await applyRes.json()) as { workspace_key: string; department_key: string };
    expect(applied.department_key).toBe('utilities');

    // DELETE /api/v1/context/departments/home_bills/utilities
    const delRes = await app.request('http://localhost/api/v1/context/departments/home_bills/utilities', {
      method: 'DELETE',
      headers: sameOriginJson,
    });
    expect(delRes.status).toBe(200);
  });

  it('adversarial hardening (Findings #1–#6): blocks generic /actions bypass, locks pinned_facts, keeps approved-unapplied diffs visible, blocks PHI/workspace_tags/telemetry_excluded sources, redacts CWE-532 audit scope, and caps 2000-line/10000-char inputs', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };
    const app = createApp({
      records: serverApi,
      departmentContext: deptService,
      tenantId,
    });
    const sameOriginJson = {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    };

    // Finding #1: generic POST /api/v1/actions rejects context.update_diff with 422 invalid_params.
    const bypassRes = await app.request('http://localhost/api/v1/actions', {
      method: 'POST',
      headers: {
        ...sameOriginJson,
        'idempotency-key': 'bypass-ctx-diff-1',
      },
      body: JSON.stringify({
        action_type: 'context.update_diff',
        params: {
          target_kind: 'workspace',
          workspace_key: 'company',
          title: 'Company',
          before_text: 'Old',
          after_text: 'New',
          added_lines: ['New'],
          removed_lines: ['Old'],
          rationale: 'Bypass attempt',
        },
        rationale: 'Bypass attempt',
        about_record_id: null,
      }),
    });
    expect(bypassRes.status).toBe(422);
    const bypassBody = (await bypassRes.json()) as { code: string };
    expect(bypassBody.code).toBe('invalid_params');

    // Finding #2: proposeContextDiff rejects pinned_facts with 422 pinned_facts_locked.
    await expect(
      deptService.proposeContextDiff({
        target_kind: 'department',
        workspace_key: 'company',
        department_key: 'procurement',
        after_text: 'Updated summary text for procurement.',
        pinned_facts: ['Attempted overwrite'],
        rationale: 'Should reject pinned_facts mutation',
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'pinned_facts_locked' });

    // Finding #3: listContextDiffProposals('waiting') keeps approved-but-unapplied diffs visible.
    const pendingDiff = await deptService.proposeContextDiff({
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'procurement',
      after_text: 'Collect three vendor quotes before issuing purchase orders.\nVerify GSTIN on every PO.',
      rationale: 'Verify approved-unapplied visibility',
      actor: owner,
    });
    await serverApi.approveAction(
      pendingDiff.proposal.id,
      pendingDiff.proposal.action_hash,
      `approve-waiting-${pendingDiff.proposal.id}`,
    );
    const waitingDiffs = await deptService.listContextDiffProposals('waiting');
    const foundApproved = waitingDiffs.find((d) => d.proposal.id === pendingDiff.proposal.id);
    expect(foundApproved).toBeDefined();
    expect(foundApproved?.proposal.state).toBe('approved');
    expect(foundApproved?.proposal.outcome).toBeNull();

    // Finding #4: assertSourceRecordsSafeInTx blocks { sensitivity: 'PHI' }, { workspace_tags: ['Clinic'] }, { telemetry_excluded: true }.
    const protectedCases = [
      { title: 'Upper PHI', sensitivity: 'PHI' },
      { title: 'Clinic tag', workspace_tags: ['Clinic'] },
      { title: 'Telemetry excluded', telemetry_excluded: true },
    ];
    for (const fields of protectedCases) {
      const recId = await withTenant(appSql, tenantId, async (tx) => {
        const created = await createRecord(tx, tenantId, {
          kind: 'mail',
          content: {
            fields,
            body: 'Synthetic protected record',
            attachments: [],
            trashed: false,
          },
          actor: owner,
          source: 'create',
          action: 'record.create',
        });
        return created.recordId;
      });
      await expect(
        deptService.proposeContextDiff({
          target_kind: 'department',
          workspace_key: 'company',
          department_key: 'logistics',
          after_text: 'Updated logistics summary.',
          rationale: 'Source record protection test',
          source_record_ids: [recId],
          actor: owner,
        }),
      ).rejects.toBeInstanceOf(DepartmentContextPhiBlockedError);
    }

    // Finding #5: CWE-532 — PAN-like department_key 'abcpk1234f' is redacted in audit_events.
    await expect(
      deptService.saveDepartmentOverlay({
        workspace_key: 'company',
        department_key: 'abcpk1234f',
        title: 'Tax',
        summary: 'Routine tax filing rules.',
        pinned_facts: [],
        actor: owner,
      }),
    ).rejects.toBeInstanceOf(ContextCardPiiBlockedError);

    const leakAudits = await withTenant(appSql, tenantId, async (tx) => tx<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_events WHERE action = 'context_overlay.leak_blocked'`);
    expect(JSON.stringify(leakAudits).toLowerCase()).not.toContain('abcpk1234f');

    // Finding #6: 2,000-line computeLineDiff runs cleanly in linear fallback, and 10,000-char 1-word summary rejects with 422.
    const before2000 = Array.from({ length: 2000 }, (_, i) => `Line ${i}`).join('\n');
    const after2000 = Array.from({ length: 2000 }, (_, i) => (i === 1999 ? 'Line updated' : `Line ${i}`)).join('\n');
    const bigDiff = computeLineDiff(before2000, after2000);
    expect(bigDiff.removed_lines).toEqual(['Line 1999']);
    expect(bigDiff.added_lines).toEqual(['Line updated']);

    const giantWord = 'a'.repeat(10_000);
    await expect(
      deptService.saveDepartmentOverlay({
        workspace_key: 'company',
        department_key: 'ops_cap',
        title: 'Cap Test',
        summary: giantWord,
        pinned_facts: [],
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_params' });

    await expect(
      deptService.proposeContextDiff({
        target_kind: 'department',
        workspace_key: 'company',
        department_key: 'ops_cap',
        after_text: giantWord,
        rationale: 'Cap test',
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_params' });
  });

  it('CodeRabbit hardening (Findings #1, #2, #3, #5): enforces 409 stale_proposal on intervening edit/delete, integrates into RollingContextService.buildForMail, reserves >=40% dept prompt budget, and persists refused audit_events', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };

    // Finding #3: 400-word workspace summary + department overlay preserves BOTH headers in prompt_block.
    const longWsSummary = Array.from({ length: 400 }, (_, i) => `policyword${i}`).join(' ');
    const promptBlock = formatEffectiveContextForPrompt(
      {
        id: 'ws-1',
        version_id: 'v-1',
        workspace_key: 'company',
        title: 'Company Operations',
        summary: longWsSummary,
        pinned_facts: ['GST notices need reply'],
        word_count: 400,
        updated_by_owner: true,
        updated_at: '2026-12-31T10:00:00Z',
      },
      {
        id: 'dept-1',
        version_id: 'v-2',
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Accounts & GST',
        summary: 'Verify vendor GSTIN and archive monthly statements.',
        pinned_facts: ['Export CA pack at month end'],
        word_count: 7,
        updated_by_owner: true,
        updated_at: '2026-12-31T10:00:00Z',
      },
    );
    expect(promptBlock).toContain('[workspace:company]');
    expect(promptBlock).toContain('[department:company/accounts]');
    expect(promptBlock).toContain('Export CA pack at month end');

    // Finding #1a: intervening edit causes 409 stale_proposal without mutating target.
    const baseOverlay = await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'stale_edit_dept',
      title: 'Stale Edit Dept',
      summary: 'Version one summary.',
      pinned_facts: ['Pinned one'],
      actor: owner,
    });
    const staleEditProp = await deptService.proposeContextDiff({
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'stale_edit_dept',
      after_text: 'Proposed version two summary.',
      rationale: 'Propose against v1',
      actor: owner,
    });
    expect(staleEditProp.diff.base_record_id).toBe(baseOverlay.id);
    expect(staleEditProp.diff.base_version_id).toBe(baseOverlay.version_id);

    await serverApi.approveAction(
      staleEditProp.proposal.id,
      staleEditProp.proposal.action_hash,
      `approve-stale-edit-${staleEditProp.proposal.id}`,
    );

    // Owner edits the overlay directly before apply -> version_id changes!
    const intervening = await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'stale_edit_dept',
      title: 'Stale Edit Dept',
      summary: 'Owner intervening edit summary.',
      pinned_facts: ['Pinned one'],
      actor: owner,
    });

    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: staleEditProp.proposal.id,
        shown_action_hash: staleEditProp.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'stale_proposal' });

    const afterStaleEdit = await deptService.getDepartmentOverlay('company', 'stale_edit_dept');
    expect(afterStaleEdit?.version_id).toBe(intervening.version_id);
    expect(afterStaleEdit?.summary).toBe('Owner intervening edit summary.');
    // Stale approved proposal is settled as failed and removed from waiting list (Minor #3).
    const waitingAfterStale = await deptService.listContextDiffProposals('waiting');
    expect(waitingAfterStale.some((d) => d.proposal.id === staleEditProp.proposal.id)).toBe(false);

    // Finding #1b: intervening delete causes 409 stale_proposal without recreating target.
    const delOverlay = await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'stale_del_dept',
      title: 'Stale Delete Dept',
      summary: 'Initial summary before delete.',
      pinned_facts: [],
      actor: owner,
    });
    const staleDelProp = await deptService.proposeContextDiff({
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'stale_del_dept',
      after_text: 'Proposed update before delete.',
      rationale: 'Propose before delete',
      actor: owner,
    });
    await serverApi.approveAction(
      staleDelProp.proposal.id,
      staleDelProp.proposal.action_hash,
      `approve-stale-del-${staleDelProp.proposal.id}`,
    );
    await deptService.deleteDepartmentOverlay('company', 'stale_del_dept', owner);

    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: staleDelProp.proposal.id,
        shown_action_hash: staleDelProp.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'stale_proposal' });
    expect(await deptService.getDepartmentOverlay('company', 'stale_del_dept')).toBeNull();
    expect(delOverlay.id).toBeTruthy();

    // Finding #5: refused apply (Kill Switch ON) persists outcome = 'refused' in audit_events!
    await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'audit_refusal_dept',
      title: 'Audit Refusal Dept',
      summary: 'Original line.',
      pinned_facts: [],
      actor: owner,
    });
    const ksProp = await deptService.proposeContextDiff({
      target_kind: 'department',
      workspace_key: 'company',
      department_key: 'audit_refusal_dept',
      after_text: 'Updated line.',
      rationale: 'Test refused audit persistence',
      actor: owner,
    });
    await serverApi.approveAction(
      ksProp.proposal.id,
      ksProp.proposal.action_hash,
      `approve-ks-audit-${ksProp.proposal.id}`,
    );
    await serverApi.setKillSwitch(true, `ks-audit-on-${ksProp.proposal.id}`);
    await expect(
      deptService.applyApprovedContextDiff({
        proposal_id: ksProp.proposal.id,
        shown_action_hash: ksProp.proposal.action_hash,
        actor: owner,
      }),
    ).rejects.toMatchObject({ status: 423, code: 'kill_switch' });
    await serverApi.setKillSwitch(false, `ks-audit-off-${ksProp.proposal.id}`);

    const refusedAudits = await withTenant(appSql, tenantId, async (tx) => tx<{ action: string; outcome: string; reason: string | null }[]>`
      SELECT action, outcome, reason FROM audit_events
      WHERE action = 'context.diff_apply'
        AND outcome = 'refused'
        AND reason = 'kill_switch'
        AND detail->>'action_proposal_id' = ${ksProp.proposal.id}`);
    expect(refusedAudits).toHaveLength(1);

    // Finding #2 + re-review Major #1: RollingContextService.buildForMail includes active department overlay
    // for explicit fields.department AND via production taxonomy fallback (nb_labels: ['Procurement']),
    // while strictly excluding Clinic/PHI mail.
    await deptService.saveDepartmentOverlay({
      workspace_key: 'company',
      department_key: 'treasury',
      title: 'Treasury Desk',
      summary: 'Reconcile weekly supplier payouts and export ledger packs.',
      pinned_facts: ['Dual sign-off for wire transfers'],
      actor: owner,
    });

    const rolling = new RollingContextService({
      sql: appSql,
      tenantId,
      resolveDepartmentOverlay: async (ws, dept) => {
        if (!dept) return null;
        const eff = await deptService.resolveEffectiveContext(ws, dept);
        return eff.department_overlay;
      },
    });

    const normalMail = {
      id: '0190e000-0000-7000-8000-000000099901',
      kind: 'mail',
      current: {
        id: '0190e000-0000-7000-8000-000000099902',
        record_id: '0190e000-0000-7000-8000-000000099901',
        seq: 1,
        parent_version_id: null,
        fields: {
          title: 'Weekly supplier payout schedule',
          workspaces: ['company'],
          department: 'treasury',
          sender: 'finance@supplier.test',
        },
        body: 'Please confirm weekly payout batch.',
        trashed: false,
        content_hash: 'e'.repeat(64),
        created_at: '2026-12-31T10:00:00Z',
        created_by: tenantId,
        source: 'create' as const,
      },
    };
    const builtNormal = await rolling.buildForMail({ mailRecord: normalMail });
    expect(builtNormal.layersUsed).toContain('A');
    expect(builtNormal.contextBlock).toContain('[department:company/treasury]');
    expect(builtNormal.contextBlock).toContain('Dual sign-off for wire transfers');

    // Production taxonomy fallback: no fields.department, only nb_labels: ['Procurement']
    const labeledMail = {
      ...normalMail,
      id: '0190e000-0000-7000-8000-000000099904',
      current: {
        ...normalMail.current,
        record_id: '0190e000-0000-7000-8000-000000099904',
        fields: {
          title: 'Vendor quote comparison',
          workspaces: ['company'],
          nb_labels: ['Procurement'],
          sender: 'quotes@supplier.test',
        },
      },
    };
    const builtLabeled = await rolling.buildForMail({ mailRecord: labeledMail });
    expect(builtLabeled.layersUsed).toContain('A');
    expect(builtLabeled.contextBlock).toContain('[department:company/procurement]');

    const clinicPhiMail = {
      ...normalMail,
      id: '0190e000-0000-7000-8000-000000099903',
      sensitivity: 'phi',
      current: {
        ...normalMail.current,
        record_id: '0190e000-0000-7000-8000-000000099903',
        fields: {
          title: 'Clinic consult note',
          workspaces: ['Clinic'],
          department: 'treasury',
          sensitivity: 'phi',
        },
      },
    };
    const builtPhi = await rolling.buildForMail({ mailRecord: clinicPhiMail });
    expect(builtPhi.skippedReason).toBe('phi_or_protected');
    expect(builtPhi.contextBlock).toBe('');
  });
});
