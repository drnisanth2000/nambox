// C7 acceptance:
// - over 10,000 simulated mails (fixed random seed) the hidden share is 10% +/- 2% and left/right is 50% +/- 2%;
// - a hidden (blind) mail shows nothing before the decision, and reveals sources + outcome after;
// - telemetry rows hold no mail text and phi = false;
// - mail 1,001 is not in the study;
// - a mail arriving after 6 months is not in the study;
// - the day-30, day-60 and day-90 looks never end the study;
// - patient (phi) mail is not counted toward the 1,000 and writes no telemetry row (decision 220).
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { createApiRouter } from '../web/routes.js';
import { assignStudySlot, createRng } from './random.js';
import { StudyService } from './study.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const STUDY_START = new Date('2027-01-01T00:00:00Z');

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xc7000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Study tenant ${tenants}`);
  return id;
}

describe('The side-by-side study (C7)', () => {
  it('over 10,000 simulated mails (fixed seed), hidden share is 10% +/- 2% and left/right is 50% +/- 2%', () => {
    const rng = createRng(20261216);
    let blindCount = 0;
    let rulesLeftCount = 0;
    const total = 10_000;
    for (let i = 0; i < total; i++) {
      const slot = assignStudySlot(rng);
      if (slot.blind) blindCount += 1;
      if (slot.rulesOnLeft) rulesLeftCount += 1;
    }
    const blindShare = blindCount / total;
    const leftShare = rulesLeftCount / total;
    expect(blindShare).toBeGreaterThanOrEqual(0.08);
    expect(blindShare).toBeLessThanOrEqual(0.12);
    expect(leftShare).toBeGreaterThanOrEqual(0.48);
    expect(leftShare).toBeLessThanOrEqual(0.52);
  });

  it('hides both proposals on a blind mail until decided, reveals sources + outcome after, and writes content-free telemetry', async () => {
    const tenant = await newTenant();
    // Deterministic RNG that returns 0.05 (blind = true) then 0.25 (rulesOnLeft = true).
    const seq = [0.05, 0.25];
    let idx = 0;
    const service = new StudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      rng: () => seq[idx++] ?? 0.5,
      now: () => new Date('2027-01-02T10:05:00Z'),
    });

    const enrolled = await service.enrollMail({
      mailId: 'mail-blind-1',
      phi: false,
      arrivedAt: new Date('2027-01-02T10:00:00Z'),
      rulesChoice: { tags: ['Company'], action: 'archive' },
      aiChoice: { tags: ['Personal'], action: 'keep' },
    });
    expect(enrolled).toEqual({
      mail_id: 'mail-blind-1',
      in_study: true,
      blind: true,
      decided: false,
      proposals: null,
      outcome: null,
    });

    // HTTP GET before decision still shows proposals: null.
    const router = createApiRouter({ study: service });
    const beforeRes = await router.request('/study/mail-blind-1');
    expect(beforeRes.status).toBe(200);
    expect(await beforeRes.json()).toMatchObject({ blind: true, decided: false, proposals: null });

    // Owner decides via HTTP matching AI -> outcome = only_ai, proposals + sources revealed.
    const decideRes = await router.request('/study/mail-blind-1/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'd-1' },
      body: JSON.stringify({ tags: ['Personal'], action: 'keep' }),
    });
    expect(decideRes.status).toBe(200);
    const after = await decideRes.json() as {
      decided: boolean; outcome: string; proposals: { source: string; label: string }[];
    };
    expect(after.decided).toBe(true);
    expect(after.outcome).toBe('only_ai');
    expect(after.proposals.map((p) => p.label)).toEqual(['Suggestion 1', 'Suggestion 2']);
    expect(after.proposals.map((p) => p.source)).toEqual(['rules', 'ai']);

    // Telemetry holds 2 engine_events (phi = false) and 2 owner_decisions, with zero mail text.
    const telemetry = await withTenant(app, tenant, async (tx) => {
      const events = await tx<{ engine: string; phi: boolean; dump: string }[]>`
        SELECT engine, phi, row_to_json(e)::text AS dump FROM telemetry.engine_events e ORDER BY engine`;
      const decisions = await tx<{ matched_proposal: boolean }[]>`
        SELECT matched_proposal FROM telemetry.owner_decisions ORDER BY matched_proposal`;
      return { events, decisions };
    });
    expect(telemetry.events).toHaveLength(2);
    expect(telemetry.events.every((e) => e.phi === false)).toBe(true);
    expect(telemetry.events.map((e) => e.dump).join(' ')).not.toContain('mail-blind-1');
    expect(telemetry.decisions).toEqual([{ matched_proposal: false }, { matched_proposal: true }]);
  });

  it('excludes mail 1,001, excludes mails after 6 months, keeps study open across day-30/60/90 looks, and excludes patient (phi) mail', async () => {
    const tenant = await newTenant();
    // Use maxMails: 3 in DB test to verify the exact boundary (mail 4 = "mail 1,001" is excluded),
    // and also verify the default STUDY_MAX_MAILS = 1000 boundary via isWindowOpen.
    const service = new StudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      maxMails: 3,
      rng: () => 0.5, // non-blind
    });

    // Verify default 1,000-mail boundary directly.
    const defaultService = new StudyService({ sql: app, tenantId: tenant, studyStart: STUDY_START });
    expect(defaultService.isWindowOpen(new Date('2027-01-10T00:00:00Z'), 999)).toBe(true);
    expect(defaultService.isWindowOpen(new Date('2027-01-10T00:00:00Z'), 1000)).toBe(false);

    // Patient (phi = true) mail is NOT counted toward the cap and writes ZERO telemetry rows.
    const phiCard = await service.enrollMail({
      mailId: 'mail-phi-1',
      phi: true,
      arrivedAt: new Date('2027-01-05T00:00:00Z'),
      rulesChoice: { tags: ['Clinic'], action: 'keep' },
      aiChoice: { tags: ['Clinic'], action: 'keep' },
    });
    expect(phiCard.in_study).toBe(false);

    const phiTelemetry = await withTenant(app, tenant, (tx) => tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM telemetry.engine_events`);
    expect(phiTelemetry[0]!.n).toBe(0);

    // Mail arriving after 6 months (2027-07-01T00:00:00Z) is NOT in the study.
    const lateCard = await service.enrollMail({
      mailId: 'mail-late-1',
      phi: false,
      arrivedAt: new Date('2027-07-01T00:00:00Z'),
      rulesChoice: { tags: ['Company'], action: 'archive' },
      aiChoice: { tags: ['Company'], action: 'archive' },
    });
    expect(lateCard.in_study).toBe(false);

    // Enroll 2 mails, then run day-30, day-60, and day-90 looks: study must NOT end!
    const m1 = await service.enrollMail({
      mailId: 'mail-1', phi: false, arrivedAt: new Date('2027-01-10T00:00:00Z'),
      rulesChoice: { tags: ['Company'], action: 'archive' }, aiChoice: { tags: ['Company'], action: 'archive' },
    });
    expect(m1.in_study).toBe(true);
    // Visible before decision: neutral labels, source: null.
    expect(m1.proposals?.map((p) => p.source)).toEqual([null, null]);

    const m2 = await service.enrollMail({
      mailId: 'mail-2', phi: false, arrivedAt: new Date('2027-02-15T00:00:00Z'),
      rulesChoice: { tags: ['Clinic'], action: 'keep' }, aiChoice: { tags: ['Clinic'], action: 'keep' },
    });
    expect(m2.in_study).toBe(true);

    for (const day of [30, 60, 90] as const) {
      const look = await service.interimLook(day);
      expect(look).toMatchObject({ day, enrolled: 2, studyEnded: false });
    }

    // Mail 3 still enrolls after day-30/60/90 looks (phi mail did NOT consume a slot).
    const m3 = await service.enrollMail({
      mailId: 'mail-3', phi: false, arrivedAt: new Date('2027-04-10T00:00:00Z'),
      rulesChoice: { tags: ['Personal'], action: 'trash' }, aiChoice: { tags: ['Personal'], action: 'trash' },
    });
    expect(m3.in_study).toBe(true);

    // Mail 4 (exceeding cap) is NOT in the study.
    const m4 = await service.enrollMail({
      mailId: 'mail-4', phi: false, arrivedAt: new Date('2027-04-11T00:00:00Z'),
      rulesChoice: { tags: ['Personal'], action: 'trash' }, aiChoice: { tags: ['Personal'], action: 'trash' },
    });
    expect(m4.in_study).toBe(false);
  });

  it('enforces idempotency, validates inputs/MailChoice, isolates tenants under RLS, verifies audit chain, sets attempt_seq=2 for llm, and wires createApp', async () => {
    const tenantA = await newTenant();
    const tenantB = await newTenant();

    expect(() => new StudyService({ sql: app, tenantId: tenantA, studyStart: new Date('invalid') })).toThrow(RangeError);
    expect(() => new StudyService({ sql: app, tenantId: tenantA, studyStart: STUDY_START, maxMails: 0 })).toThrow(RangeError);

    const svcA = new StudyService({ sql: app, tenantId: tenantA, studyStart: STUDY_START, rng: () => 0.5 });
    const svcB = new StudyService({ sql: app, tenantId: tenantB, studyStart: STUDY_START, rng: () => 0.5 });

    // Pre-study arrival is excluded; invalid Date throws 422.
    const pre = await svcA.enrollMail({
      mailId: 'mail-pre', phi: false, arrivedAt: new Date('2026-12-31T23:59:59Z'),
      rulesChoice: { tags: ['Company'], action: 'archive' }, aiChoice: { tags: ['Company'], action: 'archive' },
    });
    expect(pre.in_study).toBe(false);
    await expect(svcA.enrollMail({
      mailId: 'mail-bad-date', phi: false, arrivedAt: new Date('bad'),
      rulesChoice: { tags: ['Company'], action: 'archive' }, aiChoice: { tags: ['Company'], action: 'archive' },
    })).rejects.toMatchObject({ status: 422 });

    // Enroll 4 mails covering all 4 outcomes + idempotent re-enrollment.
    const rulesC = { tags: ['Company'], action: 'archive' as const };
    const aiC = { tags: ['Personal'], action: 'keep' as const };
    const first = await svcA.enrollMail({
      mailId: 'mail-o1', phi: false, arrivedAt: new Date('2027-01-10T00:00:00Z'),
      rulesChoice: rulesC, aiChoice: rulesC,
    });
    const reEnrolled = await svcA.enrollMail({
      mailId: 'mail-o1', phi: false, arrivedAt: new Date('2027-01-10T00:00:00Z'),
      rulesChoice: rulesC, aiChoice: rulesC,
    });
    expect(reEnrolled).toEqual(first);

    await svcA.enrollMail({ mailId: 'mail-o2', phi: false, arrivedAt: new Date('2027-01-11T00:00:00Z'), rulesChoice: rulesC, aiChoice: aiC });
    await svcA.enrollMail({ mailId: 'mail-o3', phi: false, arrivedAt: new Date('2027-01-12T00:00:00Z'), rulesChoice: rulesC, aiChoice: aiC });
    await svcA.enrollMail({ mailId: 'mail-o4', phi: false, arrivedAt: new Date('2027-01-13T00:00:00Z'), rulesChoice: rulesC, aiChoice: aiC });

    // Invalid MailChoice rejected with 422.
    await expect(svcA.decideStudyMail('mail-o1', { tags: ['Company'], action: 'bogus' as never }, 'bad-1'))
      .rejects.toMatchObject({ status: 422 });
    await expect(svcA.decideStudyMail('mail-o1', { tags: ['Company'], action: 'archive', extra: 1 } as never, 'bad-2'))
      .rejects.toMatchObject({ status: 422 });

    // All 4 outcomes + idempotent replay on same key + 409 on new key.
    const d1 = await svcA.decideStudyMail('mail-o1', rulesC, 'idem-o1');
    const d1Replay = await svcA.decideStudyMail('mail-o1', rulesC, 'idem-o1');
    expect(d1.outcome).toBe('both_agreed');
    expect(d1Replay).toEqual(d1);
    await expect(svcA.decideStudyMail('mail-o1', rulesC, 'idem-o1-other')).rejects.toMatchObject({ status: 409 });

    expect((await svcA.decideStudyMail('mail-o2', rulesC, 'idem-o2')).outcome).toBe('only_rules');
    expect((await svcA.decideStudyMail('mail-o3', aiC, 'idem-o3')).outcome).toBe('only_ai');
    expect((await svcA.decideStudyMail('mail-o4', { tags: ['Clinic'], action: 'trash' }, 'idem-o4')).outcome).toBe('neither');

    // attempt_seq: rule = 1, llm = 2.
    const seqs = await withTenant(app, tenantA, (tx) => tx<{ engine: string; attempt_seq: number }[]>`
      SELECT DISTINCT engine, attempt_seq FROM telemetry.engine_events ORDER BY engine`);
    expect(seqs).toEqual([
      { engine: 'llm', attempt_seq: 2 },
      { engine: 'rule', attempt_seq: 1 },
    ]);

    // Cross-tenant RLS isolation.
    expect((await svcB.getStudyCard('mail-o1')).in_study).toBe(false);

    // Audit chain intact.
    const { verifyAuditChain } = await import('../db/audit.js');
    const chain = await withTenant(app, tenantA, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);

    // createApp forwards opts.study.
    const { createApp } = await import('../app.js');
    const webApp = createApp({ study: svcA });
    const httpRes = await webApp.request('/api/v1/study/mail-o1');
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toMatchObject({ mail_id: 'mail-o1', outcome: 'both_agreed' });
  });
});
