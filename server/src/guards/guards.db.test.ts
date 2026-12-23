import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { MailActionRunner } from '../mail/out/runner.js';
import type { GmailChange, GmailWriter } from '../mail/out/writer.js';
import { ServerApi } from '../records/ServerApi.js';
import {
  checkHistoryDedup,
  loadRecentMailCandidatesFromDb,
  recordDedupDecisionInDb,
} from './historyDedup.js';
import {
  approveUnspamProposalInDb,
  createUnspamProposalInDb,
  evaluateSpamCandidate,
  type SpamRescueCandidate,
} from './spamRescue.js';

const PDF_SHA = 'c'.repeat(64);

describe('GB7 canonical Postgres integration (RLS, action_proposals, audit_events, runner)', () => {
  let db: TestDatabase;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantA = uuidv7();
    tenantB = uuidv7();
    await createTenant(migrateSql, tenantA, 'Dr. Meera Nair');
    await createTenant(migrateSql, tenantB, 'Dr. Arun Kumar');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('Major #5 regression: reads real mailContent/heldContent shapes with RLS isolation and writes strict mail.trash params', async () => {
    const appSql = db.as('nambox_app');

    // Real imported mail shape (fields.title, fields.sender, fields.sent_at)
    const orig = await withTenant(appSql, tenantA, (tx) =>
      createRecord(tx, tenantA, {
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Coastal Utility Bill INV-2026-5501 (Nov 2026)',
            sender: 'billing@coastalutility.example.test',
            sent_at: new Date().toISOString(),
          },
          body: 'Electricity bill INV-2026-5501 for Nov 2026.',
          attachments: [{ attachment_id: 'att-1', blob_sha256: PDF_SHA }],
          trashed: false,
        },
      }),
    );

    // Real held/patient mail shape (fields.held = 'patient') -> MUST have phi=true and empty body_text
    const held = await withTenant(appSql, tenantA, (tx) =>
      createRecord(tx, tenantA, {
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Patient follow-up summary',
            sender: 'clinic@example.test',
            sent_at: new Date().toISOString(),
            held: 'patient',
          },
          body: 'Sensitive clinical body must not be exposed to dedup body_text',
          attachments: [],
          trashed: false,
        },
      }),
    );

    const incoming = await withTenant(appSql, tenantA, (tx) =>
      createRecord(tx, tenantA, {
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Reminder: Coastal Utility Bill INV-2026-5501 (Nov 2026)',
            sender: 'billing@coastalutility.example.test',
            sent_at: new Date().toISOString(),
          },
          body: 'Reminder for bill INV-2026-5501.',
          attachments: [{ attachment_id: 'att-2', blob_sha256: PDF_SHA }],
          trashed: false,
        },
      }),
    );

    // Tenant B sees ZERO of Tenant A's records (RLS isolation)
    const candidatesB = await loadRecentMailCandidatesFromDb(appSql, tenantB);
    expect(candidatesB).toEqual([]);

    // Tenant A sees imported shapes properly mapped
    const candidatesA = await loadRecentMailCandidatesFromDb(appSql, tenantA);
    const loadedHeld = candidatesA.find((c) => c.record_id === held.recordId);
    expect(loadedHeld?.phi).toBe(true);
    expect(loadedHeld?.body_text).toBe('');
    expect(loadedHeld?.subject).toBe('Patient follow-up summary');
    expect(loadedHeld?.sender).toBe('clinic@example.test');

    const dedup = await checkHistoryDedup(
      {
        record_id: incoming.recordId,
        subject: 'Reminder: Coastal Utility Bill INV-2026-5501 (Nov 2026)',
        sender: 'billing@coastalutility.example.test',
        occurred_at: new Date().toISOString(),
        attachment_hashes: [PDF_SHA],
      },
      candidatesA,
    );
    expect(dedup.is_duplicate).toBe(true);
    expect(dedup.matched_record_id).toBe(orig.recordId);

    // Qodo #05: Reject unrelated/missing record IDs with 404
    await expect(
      recordDedupDecisionInDb(appSql, tenantA, {
        incoming_record_id: incoming.recordId,
        matched_record_id: uuidv7(),
        choice: 'delete_only',
      }),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });

    // Choosing delete_only creates a PENDING mail.trash action_proposal with strict { mail_id } params
    const decision = await recordDedupDecisionInDb(appSql, tenantA, {
      incoming_record_id: incoming.recordId,
      matched_record_id: orig.recordId,
      choice: 'delete_only',
    });
    expect(decision.state).toBe('pending_approval');
    expect(decision.action_proposal_id).toBeTruthy();

    // Qodo #15: Repeated click reuses the same pending mail.trash proposal (zero duplicates)
    const repeatDecision = await recordDedupDecisionInDb(appSql, tenantA, {
      incoming_record_id: incoming.recordId,
      matched_record_id: orig.recordId,
      choice: 'delete_only',
    });
    expect(repeatDecision.action_proposal_id).toBe(decision.action_proposal_id);

    // Reject self-merge (incoming_record_id === matched_record_id) with 422 invalid_params
    await expect(
      recordDedupDecisionInDb(appSql, tenantA, {
        incoming_record_id: incoming.recordId,
        matched_record_id: incoming.recordId,
        choice: 'update_and_delete',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_params' });

    // Qodo #14 / CR #21: update_and_delete creates a canonical pending update proposal on matched_record_id
    const updateDecision = await recordDedupDecisionInDb(appSql, tenantA, {
      incoming_record_id: incoming.recordId,
      matched_record_id: orig.recordId,
      choice: 'update_and_delete',
    });
    expect(updateDecision.update_proposal_id).toBeTruthy();
    expect(updateDecision.action_proposal_id).toBe(decision.action_proposal_id);

    // Deterministic idempotency across ticks: calling update_and_delete again returns the exact same update_proposal_id
    await new Promise((r) => setTimeout(r, 15));
    const updateDecisionRepeat = await recordDedupDecisionInDb(appSql, tenantA, {
      incoming_record_id: incoming.recordId,
      matched_record_id: orig.recordId,
      choice: 'update_and_delete',
    });
    expect(updateDecisionRepeat.update_proposal_id).toBe(updateDecision.update_proposal_id);
    expect(updateDecisionRepeat.action_proposal_id).toBe(decision.action_proposal_id);

    const [updateProposal] = await withTenant(appSql, tenantA, (tx) => tx<{ state: string }[]>`
      SELECT state FROM proposals WHERE id = ${updateDecision.update_proposal_id!}`);
    expect(updateProposal).toEqual({ state: 'pending' });

    const [proposalRow] = await withTenant(appSql, tenantA, (tx) => tx<{
      state: string;
      action_type: string;
      params: Record<string, unknown>;
    }[]>`
      SELECT state, action_type, params FROM action_proposals WHERE id = ${decision.action_proposal_id!}`);
    expect(proposalRow?.state).toBe('pending');
    expect(proposalRow?.action_type).toBe('mail.trash');
    expect(proposalRow?.params).toEqual({ mail_id: incoming.recordId });
    expect(() => checkActionParams('mail.trash', proposalRow!.params)).not.toThrow();
  });

  it('Critical #2 & Major #4 regressions: refuses malformed/unverified/spoofed unspam, handles non-UUIDs, persists refusal & expiry audits', async () => {
    const appSql = db.as('nambox_app');

    // Malformed candidate missing auth -> 422 (never 500)
    await expect(
      createUnspamProposalInDb(appSql, tenantA, {
        id: 'gm-malformed',
        spoof_status: 'verified',
        rescue_recommended: true,
        rescue_blocked: false,
      } as unknown as SpamRescueCandidate),
    ).rejects.toMatchObject({ status: 422, code: 'spoofed_sender_blocked' });

    // Unverified candidate -> 422
    const unverified = evaluateSpamCandidate({
      uid: 900,
      gmail_id: 'gm-db-unverified',
      from: 'newsletter@random.example.test',
      subject: 'Weekly newsletter',
      received_at: new Date().toISOString(),
    });
    expect(unverified.spoof_status).toBe('unverified');
    await expect(createUnspamProposalInDb(appSql, tenantA, unverified)).rejects.toMatchObject({
      status: 422,
      code: 'spoofed_sender_blocked',
    });

    // Non-UUID proposal ID -> 404 not_found (never 500 22P02)
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, 'not-a-uuid', '0'.repeat(64)),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });

    // Verified candidate -> pending proposal
    const verified = evaluateSpamCandidate({
      uid: 902,
      gmail_id: 'gm-db-verified',
      from: 'CoastalBank Statements <statements@coastalbank.example.test>',
      subject: 'CoastalBank Statement December 2026 A/c XX4471',
      received_at: new Date().toISOString(),
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.i=@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
      raw_snippet: 'Statement ready for December 2026.',
    });
    const pending = await createUnspamProposalInDb(appSql, tenantA, verified);
    expect(pending.state).toBe('pending');
    expect(pending.params.sender).toBe('statements@coastalbank.example.test');
    expect(pending.params.subject_preview).toBe('CoastalBank Statement December 2026 A/c XX4471');

    // Qodo #15: Repeated unspam proposal for same verified candidate reuses existing live pending proposal
    const pendingRepeat = await createUnspamProposalInDb(appSql, tenantA, verified);
    expect(pendingRepeat.id).toBe(pending.id);

    // Wrong hash -> 422 AND refusal audit row MUST be persisted (committed before throw)
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, pending.id, '0'.repeat(64)),
    ).rejects.toMatchObject({ status: 422, code: 'hash_mismatch' });

    const hashAudit = await withTenant(appSql, tenantA, (tx) => tx<{ outcome: string; reason: string }[]>`
      SELECT outcome, reason FROM audit_events
       WHERE action = 'mail.unspam' AND reason = 'hash_mismatch'
         AND detail ->> 'action_proposal_id' = ${pending.id}`);
    expect(hashAudit).toEqual([{ outcome: 'refused', reason: 'hash_mismatch' }]);

    // Kill switch ON -> 423 AND refusal audit row MUST be persisted
    await withTenant(appSql, tenantA, (tx) => tx`
      INSERT INTO kill_switches (tenant_id, is_on, changed_at)
      VALUES (${tenantA}, true, now())
      ON CONFLICT (tenant_id) DO UPDATE SET is_on = true, changed_at = now()`);
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, pending.id, pending.action_hash),
    ).rejects.toMatchObject({ status: 423, code: 'kill_switch' });

    const ksAudit = await withTenant(appSql, tenantA, (tx) => tx<{ outcome: string; reason: string }[]>`
      SELECT outcome, reason FROM audit_events
       WHERE action = 'mail.unspam' AND reason = 'kill_switch'
         AND detail ->> 'action_proposal_id' = ${pending.id}`);
    expect(ksAudit).toEqual([{ outcome: 'refused', reason: 'kill_switch' }]);

    // Turn kill switch OFF and test an already-expired pending proposal -> 409 AND state='expired' + decided_at + audit persisted!
    await withTenant(appSql, tenantA, (tx) => tx`
      UPDATE kill_switches SET is_on = false, changed_at = now() WHERE tenant_id = ${tenantA}`);
    const expiredCandidate = evaluateSpamCandidate({
      uid: 903,
      gmail_id: 'gm-db-expired',
      from: 'CoastalBank Statements <statements@coastalbank.example.test>',
      subject: 'CoastalBank Statement November 2026 A/c XX4471',
      received_at: new Date().toISOString(),
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.i=@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
    });
    const expiredProposal = await createUnspamProposalInDb(
      appSql,
      tenantA,
      expiredCandidate,
      { id: tenantA, kind: 'owner' },
      { now: new Date(Date.now() - 48 * 60 * 60 * 1000) },
    );

    await expect(
      approveUnspamProposalInDb(appSql, tenantA, expiredProposal.id, expiredProposal.action_hash),
    ).rejects.toMatchObject({ status: 409, code: 'proposal_expired' });

    const [expiredRow] = await withTenant(appSql, tenantA, (tx) => tx<{ state: string; decided_at: Date | null }[]>`
      SELECT state, decided_at FROM action_proposals WHERE id = ${expiredProposal.id}`);
    expect(expiredRow?.state).toBe('expired');
    expect(expiredRow?.decided_at).not.toBeNull();

    const expiredAudit = await withTenant(appSql, tenantA, (tx) => tx<{ outcome: string; reason: string }[]>`
      SELECT outcome, reason FROM audit_events
       WHERE action = 'mail.unspam' AND reason = 'proposal_expired'
         AND detail ->> 'action_proposal_id' = ${expiredProposal.id}`);
    expect(expiredAudit).toEqual([{ outcome: 'expired', reason: 'proposal_expired' }]);
  });

  it('Critical #3 integration: mail.unspam flows through ServerApi.approveAction -> MailActionRunner -> GmailWriter', async () => {
    const appSql = db.as('nambox_app');
    const serverApi = new ServerApi({ sql: appSql, tenantId: tenantA, clock: systemClock });

    const verified = evaluateSpamCandidate({
      uid: 950,
      gmail_id: 'gm-e2e-rescue-950',
      from: 'CoastalBank Statements <statements@coastalbank.example.test>',
      subject: 'CoastalBank Statement December 2026 A/c XX4471',
      received_at: new Date().toISOString(),
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.i=@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
    });

    const pending = await createUnspamProposalInDb(appSql, tenantA, verified);
    expect(pending.state).toBe('pending');

    // Approve via canonical ServerApi.approveAction -> MUST leave outcome = null for MailActionRunner!
    const approved = await serverApi.approveAction(pending.id, pending.action_hash, `approve-unspam-${pending.id}`);
    expect(approved.state).toBe('approved');
    expect(approved.outcome).toBeNull();

    // Run MailActionRunner with a mock GmailWriter -> MUST call writer.apply('gm-e2e-rescue-950', { kind: 'unspam', to: 'INBOX' })
    const applied: { gmailId: string; change: GmailChange }[] = [];
    const writer: GmailWriter = {
      apply: vi.fn(async (gmailId: string, change: GmailChange) => {
        applied.push({ gmailId, change });
      }),
    };
    const runner = new MailActionRunner({ sql: appSql, tenantId: tenantA, writer });
    const report = await runner.runApproved();
    expect(report.committed).toBe(1);
    expect(report.failed).toBe(0);
    expect(applied).toEqual([{ gmailId: 'gm-e2e-rescue-950', change: { kind: 'unspam', to: 'INBOX' } }]);

    const [settled] = await withTenant(appSql, tenantA, (tx) => tx<{ outcome: string | null; receipt: Record<string, unknown> | null }[]>`
      SELECT outcome, receipt FROM action_proposals WHERE id = ${pending.id}`);
    expect(settled?.outcome).toBe('committed');
    expect(settled?.receipt?.provider).toBe('gmail');
  });
});
