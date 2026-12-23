import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../../web/src/api/errors.js';
import { uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  checkHistoryDedup,
  loadRecentMailCandidatesFromDb,
  recordDedupDecisionInDb,
} from './historyDedup.js';
import {
  approveUnspamProposalInDb,
  createUnspamProposalInDb,
  evaluateSpamCandidate,
} from './spamRescue.js';

const PDF_SHA = 'c'.repeat(64);

describe('GB7 canonical Postgres integration (RLS, action_proposals, audit_events)', () => {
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

  it('loads 90-day dedup candidates with strict tenant RLS isolation and records pending mail.trash proposals', async () => {
    const appSql = db.as('nambox_app');

    const orig = await withTenant(appSql, tenantA, (tx) =>
      createRecord(tx, tenantA, {
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            subject: 'Coastal Utility Bill INV-2026-5501 (Nov 2026)',
            from: 'billing@coastalutility.example.test',
            occurred_at: new Date().toISOString(),
          },
          body: 'Electricity bill INV-2026-5501 for Nov 2026.',
          attachments: [{ attachment_id: 'att-1', blob_sha256: PDF_SHA }],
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
            subject: 'Reminder: Coastal Utility Bill INV-2026-5501 (Nov 2026)',
            from: 'billing@coastalutility.example.test',
            occurred_at: new Date().toISOString(),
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

    // Tenant A sees both records and detects the duplicate
    const candidatesA = await loadRecentMailCandidatesFromDb(appSql, tenantA);
    expect(candidatesA.length).toBeGreaterThanOrEqual(2);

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

    // Choosing delete_only creates a PENDING mail.trash action_proposal (never auto-deletes)
    const decision = await recordDedupDecisionInDb(appSql, tenantA, {
      incoming_record_id: incoming.recordId,
      matched_record_id: orig.recordId,
      choice: 'delete_only',
    });
    expect(decision.state).toBe('pending_approval');
    expect(decision.action_proposal_id).toBeTruthy();
    expect(decision.action_hash).toMatch(/^[0-9a-f]{64}$/);

    const [proposalRow] = await withTenant(appSql, tenantA, (tx) => tx<{ state: string; action_type: string }[]>`
      SELECT state, action_type FROM action_proposals WHERE id = ${decision.action_proposal_id!}`);
    expect(proposalRow).toEqual({ state: 'pending', action_type: 'mail.trash' });
  });

  it('refuses mail.unspam for spoofed senders and enforces §11 hash + kill-switch approval for verified rescue', async () => {
    const appSql = db.as('nambox_app');

    const spoofed = evaluateSpamCandidate({
      uid: 901,
      gmail_id: 'gm-db-spoof',
      from: 'CoastalBank <alerts@coastalbank.example.test>',
      subject: 'Verify Account XX4471',
      received_at: new Date().toISOString(),
      authentication_results: 'mx.example.test; spf=fail; dkim=fail; dmarc=fail',
    });

    await expect(createUnspamProposalInDb(appSql, tenantA, spoofed)).rejects.toMatchObject({
      status: 422,
      code: 'spoofed_sender_blocked',
    });

    const verified = evaluateSpamCandidate({
      uid: 902,
      gmail_id: 'gm-db-verified',
      from: 'CoastalBank Statements <statements@coastalbank.example.test>',
      subject: 'CoastalBank Statement December 2026 A/c XX4471',
      received_at: new Date().toISOString(),
      authentication_results: 'mx.example.test; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.d=coastalbank.example.test; dmarc=pass',
      raw_snippet: 'Statement ready for December 2026.',
    });

    const pending = await createUnspamProposalInDb(appSql, tenantA, verified);
    expect(pending.state).toBe('pending');
    expect(pending.action_type).toBe('mail.unspam');

    // Wrong hash -> 422 hash_mismatch
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, pending.id, '0'.repeat(64)),
    ).rejects.toBeInstanceOf(ApiError);

    // Kill switch ON -> 423 kill_switch
    await withTenant(appSql, tenantA, (tx) => tx`
      INSERT INTO kill_switches (tenant_id, is_on, changed_at)
      VALUES (${tenantA}, true, now())
      ON CONFLICT (tenant_id) DO UPDATE SET is_on = true, changed_at = now()`);
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, pending.id, pending.action_hash),
    ).rejects.toMatchObject({ status: 423, code: 'kill_switch' });

    // Kill switch OFF + exact shown_action_hash -> approved + audited
    await withTenant(appSql, tenantA, (tx) => tx`
      UPDATE kill_switches SET is_on = false, changed_at = now() WHERE tenant_id = ${tenantA}`);
    const approved = await approveUnspamProposalInDb(appSql, tenantA, pending.id, pending.action_hash);
    expect(approved.state).toBe('approved');
    expect(approved.decided_at).toBeTruthy();

    // Re-approving -> 409 proposal_not_pending
    await expect(
      approveUnspamProposalInDb(appSql, tenantA, pending.id, pending.action_hash),
    ).rejects.toMatchObject({ status: 409, code: 'proposal_not_pending' });
  });
});
