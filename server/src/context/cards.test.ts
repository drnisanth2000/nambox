import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  CONTEXT_CARD_KIND,
  ContextCardPiiBlockedError,
  ContextCardValidationError,
  ContextCardsService,
  formatContextForPrompt,
} from './index.js';

describe('context: Workspace Context Cards & strict PII leak check (V2-16, V2-38)', () => {
  let db: TestDatabase;
  let app: Sql;
  let tenantId: string;
  let service: ContextCardsService;

  beforeAll(async () => {
    db = await startTestDatabase();
    app = db.as('nambox_app');
    tenantId = '0190e000-0000-7000-8000-00000006b002';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Context Cards Tenant');
    service = new ContextCardsService({ sql: app, tenantId });
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('saves and updates canonical versioned cards and respects owner-locked pinned facts', async () => {
    const owner = { id: tenantId, kind: 'owner' as const };
    const first = await service.saveCard({
      workspace_key: 'company',
      title: 'Company operations',
      summary: 'Routine vendor statements and statutory tax reminders belong in the Company workspace.',
      pinned_facts: ['GST notices require reply', 'Receipts archive after filing'],
      actor: owner,
    });
    expect(first.workspace_key).toBe('company');
    expect(first.pinned_facts).toHaveLength(2);

    // Non-owner / AI proposal attempting to drop an owner-locked pinned fact is rejected.
    await expect(
      service.saveCard({
        workspace_key: 'company',
        title: 'Company operations',
        summary: 'Updated summary.',
        pinned_facts: ['Receipts archive after filing'],
        actor: { id: tenantId, kind: 'agent' },
      }),
    ).rejects.toBeInstanceOf(ContextCardValidationError);

    // Omitted actor defaults to system and cannot mutate pinned_facts either.
    await expect(
      service.saveCard({
        workspace_key: 'company',
        title: 'Company operations',
        summary: 'Updated summary.',
        pinned_facts: ['GST notices require reply', 'Receipts archive after filing', 'Sneaky added fact'],
      }),
    ).rejects.toBeInstanceOf(ContextCardValidationError);

    // Owner update succeeds as a new version on the same canonical record.
    const second = await service.saveCard({
      workspace_key: 'company',
      title: 'Company operations',
      summary: 'Updated summary for vendor invoices and monthly compliance reminders.',
      pinned_facts: ['GST notices require reply'],
      actor: owner,
    });
    expect(second.id).toBe(first.id);
    expect(second.version_id).not.toBe(first.version_id);

    const rows = await withTenant(app, tenantId, async (tx) => tx<{ kind: string }[]>`
      SELECT kind FROM records WHERE kind = ${CONTEXT_CARD_KIND}`);
    expect(rows).toHaveLength(1);
  });

  it('rejects synthetic Aadhaar, PAN, phone, email, health_id, and doctor_name with 422 and sanitized audit event', async () => {
    const cases: Array<{ label: string; summary: string; expectedHit: string }> = [
      { label: 'aadhaar', summary: 'ID number 2345 6789 0123 on record.', expectedHit: 'aadhaar' },
      { label: 'pan', summary: 'Tax code ABCPK1234F noted.', expectedHit: 'pan' },
      { label: 'phone', summary: 'Call +91 9876543210 for follow up.', expectedHit: 'phone' },
      { label: 'email', summary: 'Send mail to user@example.test directly.', expectedHit: 'email' },
      { label: 'health_id', summary: 'Patient record UHID 441234 needs triage.', expectedHit: 'health_id' },
      { label: 'doctor_name', summary: 'Referred by Dr. Kavita for consult.', expectedHit: 'doctor_name' },
    ];

    for (const c of cases) {
      let caught: unknown;
      try {
        await service.saveCard({
          workspace_key: `pii_${c.label}`,
          title: 'Unsafe card',
          summary: c.summary,
          pinned_facts: [],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContextCardPiiBlockedError);
      const err = caught as ContextCardPiiBlockedError;
      expect(err.status).toBe(422);
      expect(err.code).toBe('context_card_pii_blocked');
      expect(err.hits).toContain(c.expectedHit);
    }

    // Verify sanitized audit events recorded hit kinds ONLY — zero raw text!
    const audits = await withTenant(app, tenantId, async (tx) => tx<{ action: string; outcome: string; detail: Record<string, unknown> }[]>`
      SELECT action, outcome, detail
      FROM audit_events
      WHERE action = 'context_card.leak_blocked'
      ORDER BY seq ASC`);
    expect(audits).toHaveLength(cases.length);
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toMatch(/2345 6789 0123|ABCPK1234F|9876543210|user@example\.test|441234|Kavita/i);
    for (const a of audits) {
      expect(a.outcome).toBe('refused');
      expect(Array.isArray(a.detail.hits)).toBe(true);
      expect(a.detail.strict).toBe(true);
    }
  });

  it('formatContextForPrompt enforces the token cap while keeping pinned facts prioritized', () => {
    const longSummary = Array.from({ length: 260 }, () => 'operational').join(' ');
    const promptBlock = formatContextForPrompt(
      [
        {
          workspace_key: 'company',
          title: 'Company',
          summary: longSummary,
          pinned_facts: ['Monthly GST reminder stays active'],
        },
        {
          workspace_key: 'finance',
          title: 'Finance',
          summary: longSummary,
          pinned_facts: ['Bank statements belong in Finance'],
        },
      ],
      300,
    );
    expect(promptBlock.length).toBeLessThanOrEqual(300 * 4);
    expect(promptBlock).toContain('Monthly GST reminder stays active');
    expect(promptBlock).toContain('Bank statements belong in Finance');
  });

  it('redacts PII-bearing workspace_key values before writing context_card.leak_blocked audit events', async () => {
    const piiKeys = ['9876543210', '234567890123', 'abcpk1234f', 'dr_rao'];
    for (const key of piiKeys) {
      await expect(
        service.saveCard({
          workspace_key: key,
          title: 'Unsafe key card',
          summary: 'Normal summary.',
          pinned_facts: [],
        }),
      ).rejects.toBeInstanceOf(ContextCardPiiBlockedError);
    }
    const audits = await withTenant(app, tenantId, async (tx) => tx<{ detail: Record<string, unknown> }[]>`
      SELECT detail
      FROM audit_events
      WHERE action = 'context_card.leak_blocked'
      ORDER BY seq DESC
      LIMIT 4`);
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toMatch(/9876543210|234567890123|abcpk1234f|dr_rao/i);
    expect(audits.every((a) => a.detail.workspace_key === 'redacted')).toBe(true);
  });
});
