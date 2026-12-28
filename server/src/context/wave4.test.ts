// Wave 4 comprehensive unit & DB tests:
// - R3-16: 4-Layer DPDP/HIPAA-Safe Rolling Context (Layers A-D, DMARC/DKIM gate, SQL PHI exclusion,
//          90-day topic archive, C3 leak check, LiveCodebook coding, /ai/revise & /proposals/run-now)
// - R3-17: Calendar Persistence & RFC 5545 .ics export (CRLF, 75-octet folding, escaping, PHI redaction,
//          record_relations edge, no due_at double-count in v_lifemap_open_loops)
// - R3-18: Staged Reply Attachments (allowlist, magic bytes, BiDi filename sanitization, 10MiB/18MiB caps,
//          Keyring AES-256-GCM at rest, SHA-256 re-verification, deterministic wipe/sweep,
//          path-scoped 22 MiB listen.ts cap, MailActionRunner send+wipe)
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { buildCalendarIcs } from '../calendar/ics.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  MailActionRunner,
  StagedAttachmentError,
  StagedAttachmentStore,
  sanitizeAttachmentFilename,
  type MailSender,
  type OutgoingMessage,
} from '../mail/out/index.js';
import { ServerApi } from '../records/ServerApi.js';
import { Keyring } from '../secrets/keyring.js';
import { createApp } from '../app.js';
import { listen } from '../web/listen.js';
import {
  ContextCardsService,
  ROLLING_CONTEXT_MAX_CHARS,
  RollingContextService,
} from './index.js';

const JSON_HEADERS = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('Wave 4 Server: R3-16 Rolling Context, R3-17 Calendar/.ics, R3-18 Staged Attachments', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantId: string;
  let keyring: Keyring;
  let tempDir: string;
  let stagedDir: string;
  let records: ServerApi;
  let contextCards: ContextCardsService;
  let rollingContext: RollingContextService;
  let stagedAttachments: StagedAttachmentStore;

  const fixedNow = new Date('2026-12-28T10:00:00.000Z');

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantId = '0190e000-0000-7000-8000-000000040004';
    await createTenant(migrateSql, tenantId, 'Wave 4 Synthetic Tenant');
    await withTenant(migrateSql, tenantId, async (tx) => {
      await tx`
        INSERT INTO registries (tenant_id, registry)
        VALUES (${tenantId}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
        ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
      `;
    });

    keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    tempDir = await mkdtemp(join(tmpdir(), 'nambox-wave4-'));
    stagedDir = join(tempDir, 'staged_attachments');

    records = new ServerApi({
      sql,
      tenantId,
      clock: { now: () => fixedNow },
      sendAs: (addr) => addr.toLowerCase() === 'owner@clinic-synth.example',
    });
    contextCards = new ContextCardsService({ sql, tenantId, now: () => fixedNow });
    rollingContext = new RollingContextService({ sql, tenantId, now: () => fixedNow });
    stagedAttachments = new StagedAttachmentStore({
      keyring,
      dir: stagedDir,
      now: () => fixedNow,
    });
  }, 180_000);

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    await db?.stop();
  });

  // ============================================================================
  // R3-16: 4-Layer DPDP/HIPAA-Safe Rolling Context
  // ============================================================================

  describe('R3-16: 4-Layer Rolling Context', () => {
    it('manages Person & Topic Context Cards via HTTP, blocks patient person cards & C3 leaks, and auto-archives >90d topics', async () => {
      const app = createApp({
        tenantId,
        records,
        rollingContext,
        calendar: { sql, tenantId, now: () => fixedNow },
        stagedAttachments,
      });

      // 1. Reject patient person card
      const patientPersonRes = await app.request('/api/v1/context-cards/people', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          display_label: 'Synthetic Patient Label',
          email_addresses: ['patient-synth@example.test'],
          is_patient: true,
        }),
      });
      expect(patientPersonRes.status).toBe(422);

      // 2. Reject person card with clinical role keyword
      const clinicalRoleRes = await app.request('/api/v1/context-cards/people', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          display_label: 'Synthetic Person',
          email_addresses: ['person-synth@example.test'],
          role: 'OPD patient follow-up',
        }),
      });
      expect(clinicalRoleRes.status).toBe(422);

      // 3. Reject person card with PII (PAN) in role
      const piiRoleRes = await app.request('/api/v1/context-cards/people', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          display_label: 'Aarav Synth',
          email_addresses: ['aarav@work-synth.example'],
          role: 'Tax advisor PAN ABCPK1234F',
        }),
      });
      expect(piiRoleRes.status).toBe(422);

      // 4. Create valid multi-email collaborator person card
      const createPersonRes = await app.request('/api/v1/context-cards/people', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          display_label: 'Meera Collaborator',
          email_addresses: ['meera.work@synth.example', 'meera.alt@synth.example'],
          role: 'Operations Coordinator',
          projects: ['Annual Audit', 'Vendor Renewal'],
          reply_tone: 'Concise and warm',
        }),
      });
      expect(createPersonRes.status).toBe(201);
      const savedPerson = await createPersonRes.json() as { id: string; email_addresses: string[] };
      expect(savedPerson.email_addresses).toEqual(['meera.work@synth.example', 'meera.alt@synth.example']);

      const listPeopleRes = await app.request('/api/v1/context-cards/people');
      expect(listPeopleRes.status).toBe(200);
      const listPeople = await listPeopleRes.json() as { people: Array<{ id: string }> };
      expect(listPeople.people.some((p) => p.id === savedPerson.id)).toBe(true);

      // 5. Reject Topic card containing PII (email / PAN) via strict C3 check (422)
      const leakTopicRes = await app.request('/api/v1/context-cards/topics', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Vendor Renewal',
          summary: 'Send contract to secret-person@synth.example before Friday.',
        }),
      });
      expect(leakTopicRes.status).toBe(422);

      // 6. Create valid fresh Topic card
      const freshTopicRes = await app.request('/api/v1/context-cards/topics', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Annual Audit',
          summary: 'FY statutory filing checklist is due end of quarter; keep invoices grouped by vendor.',
          keywords: ['audit', 'invoice', 'renewal'],
        }),
      });
      expect(freshTopicRes.status).toBe(201);
      const freshTopic = await freshTopicRes.json() as { id: string };

      // 7. Create a stale Topic card (> 90 days old) using an older clock service and verify auto-archive hides it
      const oldDate = new Date(fixedNow.getTime() - 95 * 86_400_000);
      const oldContextSvc = new RollingContextService({ sql, tenantId, now: () => oldDate });
      const staleTopic = await oldContextSvc.saveTopic({
        title: 'Old Archived Topic',
        summary: 'Completed project from over ninety days ago.',
        keywords: ['legacy'],
      });

      const activeTopicsRes = await app.request('/api/v1/context-cards/topics');
      const activeTopics = await activeTopicsRes.json() as { topics: Array<{ id: string }> };
      expect(activeTopics.topics.some((t) => t.id === freshTopic.id)).toBe(true);
      expect(activeTopics.topics.some((t) => t.id === staleTopic.id)).toBe(false);

      // 8. Soft-delete stale topic via DELETE route
      const delRes = await app.request(`/api/v1/context-cards/topics/${staleTopic.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delRes.status).toBe(200);
    });

    it('assembles all 4 layers with DMARC/DKIM gate, SQL PHI exclusion, <=3200 char budget, Codebook coding, and wires into /ai/revise & /proposals/run-now', async () => {
      // Seed Layer A workspace context card
      await contextCards.saveCard({
        workspace_key: 'company',
        title: 'Company Ops',
        summary: 'Vendor renewals and quarterly audit correspondence belong in Company.',
        pinned_facts: ['Prefer brief confirmations'],
        actor: { id: tenantId, kind: 'owner' },
      });

      const ownerActor = { id: tenantId, kind: 'owner' as const };

      // Seed historical mail for Layer D:
      // (a) Verified mail from Meera's ALTERNATE email address (same person via Layer B multi-email!)
      // (b) PHI mail in the same thread (MUST be SQL-excluded!)
      // (c) Held/vault mail from Meera (MUST be SQL-excluded!)
      // (d) Unverified spoofed mail from Meera (MUST be excluded!)
      const mailIds = await withTenant(sql, tenantId, async (tx) => {
        const hist1 = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Previous audit invoice batch',
              sender: 'Meera Collaborator <meera.alt@synth.example>',
              thread_id: 'thr-audit-01',
              auth_dmarc: 'pass',
              kept_summary: 'Confirmed Q3 vendor invoice schedule for Annual Audit.',
              workspace_tags: ['company'],
            },
            body: 'Confirmed Q3 vendor invoice schedule.',
            attachments: [],
            trashed: false,
          },
        });

        // PHI mail in same thread — must NEVER leak into Layer D
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Clinical lab report',
              sender: 'meera.work@synth.example',
              thread_id: 'thr-audit-01',
              auth_dmarc: 'pass',
              sensitivity: 'phi',
              patient_classified: true,
              kept_summary: 'SECRET_PHI_MARKER_NEVER_LEAK',
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });

        // Held mail from same sender — must NEVER leak into Layer D
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Held record',
              sender: 'meera.work@synth.example',
              auth_dmarc: 'pass',
              held: 'patient_hold',
              kept_summary: 'SECRET_HELD_MARKER_NEVER_LEAK',
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });

        // Incoming verified mail from Meera's PRIMARY email
        const incomingVerified = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Annual Audit vendor renewal follow-up',
              sender: 'Meera Collaborator <meera.work@synth.example>',
              to: ['owner@clinic-synth.example'],
              thread_id: 'thr-audit-01',
              auth_dmarc: 'pass',
              workspace_tags: ['company'],
            },
            body: 'Please confirm if the Annual Audit renewal checklist is ready.',
            attachments: [],
            trashed: false,
          },
        });

        // Incoming UNVERIFIED spoofed mail claiming to be Meera
        const incomingUnverified = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Spoofed request',
              sender: 'meera.work@synth.example',
              to: ['owner@clinic-synth.example'],
              auth_dmarc: 'fail',
              auth_dkim: 'fail',
              workspace_tags: ['company'],
            },
            body: 'Wire transfer urgently.',
            attachments: [],
            trashed: false,
          },
        });

        // Incoming PHI mail — must NEVER receive Rolling Context
        const incomingPhi = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Patient discharge summary',
              sender: 'meera.work@synth.example',
              auth_dmarc: 'pass',
              sensitivity: 'phi',
              patient_classified: true,
              workspace_tags: ['Patients'],
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });

        return {
          hist1: hist1.recordId,
          incomingVerified: incomingVerified.recordId,
          incomingUnverified: incomingUnverified.recordId,
          incomingPhi: incomingPhi.recordId,
        };
      });

      const verifiedRec = await records.getRecord(mailIds.incomingVerified);
      const assembled = await rollingContext.buildForMail({ mailRecord: verifiedRec });
      expect(assembled.leakBlocked).toBe(false);
      expect(assembled.layersUsed).toEqual(['A', 'B', 'C', 'D']);
      expect(assembled.charCount).toBeLessThanOrEqual(ROLLING_CONTEXT_MAX_CHARS);
      expect(assembled.contextBlock.startsWith('<HISTORICAL_CONTEXT_DATA>')).toBe(true);
      expect(assembled.contextBlock.endsWith('</HISTORICAL_CONTEXT_DATA>')).toBe(true);
      // Real collaborator name and emails MUST be Codebook-coded, NEVER plaintext!
      expect(assembled.contextBlock).not.toContain('Meera Collaborator');
      expect(assembled.contextBlock).not.toContain('meera.work@synth.example');
      expect(assembled.contextBlock).not.toContain('meera.alt@synth.example');
      expect(assembled.contextBlock).toMatch(/\[NB_[EC]_[0-9A-F]{4}\]/);
      // Historical non-PHI kept_summary from Meera's alternate address IS included
      expect(assembled.contextBlock).toContain('Confirmed Q3 vendor invoice schedule');
      // PHI and Held records are SQL-excluded
      expect(assembled.contextBlock).not.toContain('SECRET_PHI_MARKER_NEVER_LEAK');
      expect(assembled.contextBlock).not.toContain('SECRET_HELD_MARKER_NEVER_LEAK');

      // Unverified sender: Layer B and same-person Layer D MUST be gated off!
      const unverifiedRec = await records.getRecord(mailIds.incomingUnverified);
      const unverifiedRes = await rollingContext.buildForMail({ mailRecord: unverifiedRec });
      expect(unverifiedRes.layersUsed).not.toContain('B');
      expect(unverifiedRes.layersUsed).not.toContain('D');

      // PHI incoming mail: ZERO rolling context attached!
      const phiRec = await records.getRecord(mailIds.incomingPhi);
      const phiRes = await rollingContext.buildForMail({ mailRecord: phiRec });
      expect(phiRes.layersUsed).toEqual([]);
      expect(phiRes.contextBlock).toBe('');
      expect(phiRes.skippedReason).toBe('phi_or_protected');

      // Wire into /api/v1/ai/revise and /api/v1/proposals/run-now
      const app = createApp({
        tenantId,
        records,
        rollingContext,
      });

      const reviseRes = await app.request('/api/v1/ai/revise', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: mailIds.incomingVerified,
          instruction: 'Mark high priority and keep in Company',
        }),
      });
      expect(reviseRes.status).toBe(200);
      const reviseBody = await reviseRes.json() as {
        redacted_prompt: string;
        context_layers_used: string[];
      };
      expect(reviseBody.context_layers_used).toEqual(['A', 'B', 'C', 'D']);
      expect(reviseBody.redacted_prompt).toContain('<HISTORICAL_CONTEXT_DATA>');
      expect(reviseBody.redacted_prompt).not.toContain('meera.work@synth.example');

      // Respect include_rolling_context: false
      const reviseNoCtx = await app.request('/api/v1/ai/revise', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: mailIds.incomingVerified,
          instruction: 'Keep concise',
          include_rolling_context: false,
        }),
      });
      expect(reviseNoCtx.status).toBe(200);
      const reviseNoCtxBody = await reviseNoCtx.json() as {
        redacted_prompt: string;
        context_layers_used: string[];
      };
      expect(reviseNoCtxBody.context_layers_used).toEqual([]);
      expect(reviseNoCtxBody.redacted_prompt).not.toContain('<HISTORICAL_CONTEXT_DATA>');

      // Triage run-now returns context_layers_used
      const runNowRes = await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_ids: [mailIds.incomingVerified],
          force: true,
        }),
      });
      expect(runNowRes.status).toBe(200);
      const runNowBody = await runNowRes.json() as {
        results: Array<{ record_id: string; context_layers_used: string[] }>;
      };
      expect(runNowBody.results[0]?.context_layers_used).toEqual(['A', 'B', 'C', 'D']);
    });
  });

  // ============================================================================
  // R3-17: Calendar Persistence & RFC 5545 .ics Download
  // ============================================================================

  describe('R3-17: Calendar Persistence & RFC 5545 .ics Download', () => {
    it('builds RFC 5545 compliant .ics with CRLF, 75-octet folding, escaping, and PHI redaction', () => {
      const longTitle = 'Quarterly Vendor Review, Budget; Check \\ Follow-up ' + 'A'.repeat(90);
      const normalIcs = buildCalendarIcs(
        {
          id: 'evt-123',
          title: longTitle,
          event_start_at: '2026-12-30T09:30:00.000Z',
          event_end_at: '2026-12-30T10:30:00.000Z',
          event_location: 'Room 4, Main; Wing',
          event_notes: 'Line 1, with comma\nLine 2; with semicolon',
          is_phi: false,
        },
        fixedNow,
      );

      expect(normalIcs).toContain('BEGIN:VCALENDAR\r\n');
      expect(normalIcs).toContain('BEGIN:VEVENT\r\n');
      expect(normalIcs).toContain('DTSTART:20261230T093000Z\r\n');
      expect(normalIcs).toContain('DTEND:20261230T103000Z\r\n');
      expect(normalIcs).toContain('LOCATION:Room 4\\, Main\\; Wing\r\n');
      expect(normalIcs).toContain('DESCRIPTION:Line 1\\, with comma\\nLine 2\\; with semicolon\r\n');
      expect(normalIcs).toContain('END:VEVENT\r\nEND:VCALENDAR\r\n');

      // Every individual CRLF-delimited line MUST be <= 75 octets!
      const rawLines = normalIcs.split('\r\n').filter((l) => l.length > 0);
      for (const line of rawLines) {
        expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
      }

      // PHI redaction: generic SUMMARY, empty DESCRIPTION, no LOCATION
      const phiIcs = buildCalendarIcs(
        {
          id: 'evt-phi',
          title: 'Synthetic Clinical Visit',
          event_start_at: '2026-12-30T14:00:00.000Z',
          event_location: 'Clinic Room 2',
          event_notes: 'Sensitive clinical note',
          is_phi: true,
        },
        fixedNow,
      );
      expect(phiIcs).toContain('SUMMARY:Private Appointment\r\n');
      expect(phiIcs).toContain('DESCRIPTION:\r\n');
      expect(phiIcs).not.toContain('LOCATION:');
      expect(phiIcs).not.toContain('Synthetic Clinical Visit');
      expect(phiIcs).not.toContain('Sensitive clinical note');
    });

    it('persists canonical calendar_event records, links record_relations, enforces PHI safety, avoids v_lifemap_open_loops double-counting, and serves .ics', async () => {
      const app = createApp({
        tenantId,
        records,
        calendar: { sql, tenantId, now: () => fixedNow },
      });

      const ownerActor = { id: tenantId, kind: 'owner' as const };
      const { normalMailId, phiMailId } = await withTenant(sql, tenantId, async (tx) => {
        const m1 = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: { title: 'Vendor sync invite', sender: 'ops@synth.example' },
            body: 'Let us meet Thursday at 10 AM.',
            attachments: [],
            trashed: false,
          },
        });
        const m2 = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Patient follow-up',
              sender: 'desk@clinic-synth.example',
              sensitivity: 'phi',
              patient_classified: true,
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
        return { normalMailId: m1.recordId, phiMailId: m2.recordId };
      });

      // 1. Create normal calendar event linked to source mail
      const createRes = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Vendor Sync',
          event_start_at: '2026-12-31T10:00:00.000Z',
          event_end_at: '2026-12-31T11:00:00.000Z',
          event_location: 'Conference Room A',
          event_notes: 'Review Q1 pricing',
          source_mail_id: normalMailId,
        }),
      });
      expect(createRes.status).toBe(201);
      const evt = await createRes.json() as {
        id: string;
        is_phi: boolean;
        gcal_disabled: boolean;
        source_mail_id: string;
      };
      expect(evt.is_phi).toBe(false);
      expect(evt.gcal_disabled).toBe(false);
      expect(evt.source_mail_id).toBe(normalMailId);

      // Verify record_relations edge exists AND v_lifemap_open_loops does NOT include calendar_event
      await withTenant(sql, tenantId, async (tx) => {
        const rels = await tx<{ relation_type: string }[]>`
          SELECT relation_type FROM record_relations
          WHERE from_record_id = ${evt.id}::uuid AND to_record_id = ${normalMailId}::uuid`;
        expect(rels).toHaveLength(1);
        expect(rels[0]?.relation_type).toBe('derived_from');

        const openLoops = await tx<{ id: string }[]>`
          SELECT id FROM v_lifemap_open_loops WHERE id = ${evt.id}::uuid`;
        expect(openLoops).toHaveLength(0);
      });

      // 2. PHI source mail: reject plaintext event_notes (422)
      const phiNotesRes = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Clinical Follow-up',
          event_start_at: '2026-12-31T14:00:00.000Z',
          event_notes: 'Plaintext clinical note should be rejected',
          source_mail_id: phiMailId,
        }),
      });
      expect(phiNotesRes.status).toBe(422);

      // 3. PHI source mail without notes: succeeds with is_phi: true, generic title, gcal_disabled: true
      const phiEvtRes = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Clinical Follow-up',
          event_start_at: '2026-12-31T14:00:00.000Z',
          source_mail_id: phiMailId,
        }),
      });
      expect(phiEvtRes.status).toBe(201);
      const phiEvt = await phiEvtRes.json() as {
        id: string;
        title: string;
        is_phi: boolean;
        gcal_disabled: boolean;
      };
      expect(phiEvt.is_phi).toBe(true);
      expect(phiEvt.gcal_disabled).toBe(true);
      expect(phiEvt.title).toBe('Private Appointment');

      // 4. GET /api/v1/calendar/events returns ordered list & upcoming_count
      const listRes = await app.request('/api/v1/calendar/events');
      expect(listRes.status).toBe(200);
      const listed = await listRes.json() as { events: Array<{ id: string }>; upcoming_count: number };
      expect(listed.events.map((e) => e.id)).toEqual([evt.id, phiEvt.id]);
      expect(listed.upcoming_count).toBe(2);

      // 5. GET /api/v1/calendar/events/:id/ics returns RFC 5545 text/calendar
      const icsRes = await app.request(`/api/v1/calendar/events/${phiEvt.id}/ics`);
      expect(icsRes.status).toBe(200);
      expect(icsRes.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
      expect(icsRes.headers.get('content-disposition')).toBe('attachment; filename="nambox-event.ics"');
      const icsText = await icsRes.text();
      expect(icsText).toContain('SUMMARY:Private Appointment\r\n');
      expect(icsText).toContain('DESCRIPTION:\r\n');

      // 6. DELETE /api/v1/calendar/events/:id soft-trashes event
      const delRes = await app.request(`/api/v1/calendar/events/${evt.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delRes.status).toBe(200);

      const icsAfterDel = await app.request(`/api/v1/calendar/events/${evt.id}/ics`);
      expect(icsAfterDel.status).toBe(404);
    });
  });

  // ============================================================================
  // R3-18: Staged Reply Attachments
  // ============================================================================

  describe('R3-18: Staged Reply Attachments', () => {
    it('enforces allowlist, magic bytes, BiDi filename sanitization, 10MiB/18MiB caps, AES-256-GCM at rest, SHA-256 verification, and deterministic wipe', async () => {
      // Filename sanitization: path traversal, control chars, Unicode BiDi RLO (\u202e)
      expect(sanitizeAttachmentFilename('../../evil/\u202efdp.exe\x07.pdf')).toBe('fdp.exe.pdf');
      const longName = `${'a'.repeat(220)}.pdf`;
      expect(sanitizeAttachmentFilename(longName).length).toBeLessThanOrEqual(180);
      expect(sanitizeAttachmentFilename(longName).endsWith('.pdf')).toBe(true);

      // Disallowed extensions rejected with 422 invalid_attachment_type
      for (const bad of ['payload.exe', 'script.js', 'page.html', 'icon.svg', 'macro.xlsm']) {
        await expect(
          stagedAttachments.stage(tenantId, { filename: bad, bytes: Buffer.from('hello') }),
        ).rejects.toMatchObject({ status: 422, code: 'invalid_attachment_type' });
      }

      // Mismatched magic bytes rejected with 422 invalid_attachment_type
      await expect(
        stagedAttachments.stage(tenantId, { filename: 'fake.pdf', bytes: Buffer.from('NOT A PDF') }),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_attachment_type' });
      await expect(
        stagedAttachments.stage(tenantId, { filename: 'fake.png', bytes: VALID_JPG }),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_attachment_type' });

      // Oversized single file (> 10 MiB) rejected with 413
      const over10MiB = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41);
      over10MiB.write('%PDF-');
      await expect(
        stagedAttachments.stage(tenantId, { filename: 'huge.pdf', bytes: over10MiB }),
      ).rejects.toMatchObject({ status: 413, code: 'attachment_too_large' });

      // Valid allowlisted binary formats succeed
      const stagedPdf = await stagedAttachments.stage(tenantId, { filename: 'invoice.pdf', bytes: VALID_PDF });
      const stagedPng = await stagedAttachments.stage(tenantId, { filename: 'scan.png', bytes: VALID_PNG });
      const stagedDocx = await stagedAttachments.stage(tenantId, { filename: 'memo.docx', bytes: VALID_ZIP });
      const stagedWebp = await stagedAttachments.stage(tenantId, { filename: 'photo.webp', bytes: VALID_WEBP });
      expect(stagedPdf.mime).toBe('application/pdf');
      expect(stagedPng.mime).toBe('image/png');
      expect(stagedDocx.mime).toContain('wordprocessingml');
      expect(stagedWebp.mime).toBe('image/webp');

      // Ciphertext on disk does NOT contain plaintext PDF header
      const diskCipher = await readFile(join(stagedDir, tenantId, `${stagedPdf.attachment_id}.enc`));
      expect(diskCipher.includes(Buffer.from('%PDF-1.4'))).toBe(false);

      // readAndVerify succeeds with matching SHA-256 and rejects mismatched SHA-256
      const verified = await stagedAttachments.readAndVerify(tenantId, stagedPdf.attachment_id, stagedPdf.sha256);
      expect(verified.content.equals(VALID_PDF)).toBe(true);

      await expect(
        stagedAttachments.readAndVerify(tenantId, stagedPdf.attachment_id, '0'.repeat(64)),
      ).rejects.toBeInstanceOf(StagedAttachmentError);

      // Wrong keyring fails decryption
      const wrongRingStore = new StagedAttachmentStore({
        keyring: new Keyring([{ version: 1, key: randomBytes(32) }]),
        dir: stagedDir,
        now: () => fixedNow,
      });
      await expect(
        wrongRingStore.readAndVerify(tenantId, stagedPdf.attachment_id, stagedPdf.sha256),
      ).rejects.toMatchObject({ code: 'attachment_hash_mismatch' });

      // Action param schema validation (<= 10 files, <= 18 MiB total, 64-hex sha256)
      const validAttRef = {
        id: stagedPdf.attachment_id,
        filename: stagedPdf.filename,
        sha256: stagedPdf.sha256,
        size_bytes: stagedPdf.size_bytes,
        mime: stagedPdf.mime,
      };
      expect(() =>
        checkActionParams('mail.reply', {
          mail_id: '0190e000-0000-7000-8000-000000000111',
          from_address: 'owner@clinic-synth.example',
          to: ['meera.work@synth.example'],
          subject: 'Re: Invoice',
          body: 'Attached please find the invoice.',
          attachments: [validAttRef],
        }),
      ).not.toThrow();

      // Reject > 18 MiB total across multiple attachments
      const bigAttRef = { ...validAttRef, size_bytes: 9 * 1024 * 1024 + 1 };
      expect(() =>
        checkActionParams('mail.reply', {
          mail_id: '0190e000-0000-7000-8000-000000000111',
          from_address: 'owner@clinic-synth.example',
          to: ['meera.work@synth.example'],
          subject: 'Re: Too Big',
          body: 'Too big',
          attachments: [bigAttRef, bigAttRef],
        }),
      ).toThrow();

      // sweepExpired cleans up expired files
      const expired = await stagedAttachments.stage(tenantId, {
        filename: 'old.txt',
        bytes: Buffer.from('temporary note'),
        expiresAt: new Date(fixedNow.getTime() - 1000),
      });
      const swept = await stagedAttachments.sweepExpired(fixedNow);
      expect(swept).toBeGreaterThanOrEqual(1);
      await expect(stat(join(stagedDir, tenantId, `${expired.attachment_id}.enc`))).rejects.toThrow();

      // Deterministic wipeAllForTenant removes remaining files
      await stagedAttachments.wipeAllForTenant(tenantId);
      await expect(stat(join(stagedDir, tenantId, `${stagedPdf.attachment_id}.enc`))).rejects.toThrow();
    });

    it('enforces path-scoped 22 MiB body cap in listen.ts ONLY on POST /api/v1/mail/attachments/stage while keeping 1 MiB cap elsewhere', async () => {
      const app = createApp({
        tenantId,
        records,
        stagedAttachments,
      });
      const running = await listen(app, { host: '127.0.0.1', port: 0 });
      try {
        // 1.5 MiB PDF staged via multipart/form-data to /api/v1/mail/attachments/stage MUST SUCCEED (> 1 MiB, < 22 MiB)
        const bigPdf = Buffer.alloc(1.5 * 1024 * 1024, 0x20);
        bigPdf.write('%PDF-1.4\n');
        const form = new FormData();
        form.append('file', new Blob([bigPdf], { type: 'application/pdf' }), 'report-1.5mb.pdf');
        const stageRes = await fetch(`${running.url}/api/v1/mail/attachments/stage`, {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin' },
          body: form,
        });
        expect(stageRes.status).toBe(201);
        const staged = await stageRes.json() as { attachment_id: string; sha256: string; size_bytes: number };
        expect(staged.size_bytes).toBe(bigPdf.byteLength);

        // DELETE /api/v1/mail/attachments/:id wipes immediately
        const delRes = await fetch(`${running.url}/api/v1/mail/attachments/${staged.attachment_id}`, {
          method: 'DELETE',
          headers: JSON_HEADERS,
        });
        expect(delRes.status).toBe(200);
        await expect(stat(join(stagedDir, tenantId, `${staged.attachment_id}.enc`))).rejects.toThrow();

        // 1.5 MiB JSON posted to ANY other route MUST fail with 413 payload_too_large!
        const oversizedJson = JSON.stringify({ pad: 'x'.repeat(1.5 * 1024 * 1024) });
        const otherRes = await fetch(`${running.url}/api/v1/records/query`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: oversizedJson,
        });
        expect(otherRes.status).toBe(413);
      } finally {
        await running.close();
      }
    });

    it('stages from existing mail via stage-from-mail and sends+wipes staged attachments in MailActionRunner', async () => {
      const attHash = sha256(VALID_PDF);
      const ownerActor = { id: tenantId, kind: 'owner' as const };
      const mailId = await withTenant(sql, tenantId, async (tx) => {
        const created = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Original invoice',
              sender: 'vendor@synth.example',
              to: ['owner@clinic-synth.example'],
              gmail: { gmail_id: 'gm-att-1', message_id: '<orig-1@synth.example>' },
              attachments: [{ id: 'att-1', name: 'vendor-invoice.pdf', sha256: attHash }],
            },
            body: 'See attached.',
            attachments: [],
            trashed: false,
          },
        });
        return created.recordId;
      });

      const app = createApp({
        tenantId,
        records,
        stagedAttachments,
        fetchMailAttachment: async ({ attachmentHash }) => (attachmentHash === attHash ? VALID_PDF : null),
      });

      const stageFromMailRes = await app.request('/api/v1/mail/attachments/stage-from-mail', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: mailId, attachment_id: 'att-1' }),
      });
      expect(stageFromMailRes.status).toBe(201);
      const staged = await stageFromMailRes.json() as {
        attachment_id: string;
        filename: string;
        sha256: string;
        size_bytes: number;
        mime: string;
      };
      expect(staged.sha256).toBe(attHash);

      // Create & approve a mail.reply action proposal with the staged attachment
      const proposal = await records.createActionProposal(
        'mail.reply',
        {
          mail_id: mailId,
          from_address: 'owner@clinic-synth.example',
          to: ['vendor@synth.example'],
          subject: 'Re: Original invoice',
          body: 'Returning signed copy.',
          attachments: [
            {
              id: staged.attachment_id,
              filename: staged.filename,
              sha256: staged.sha256,
              size_bytes: staged.size_bytes,
              mime: staged.mime,
            },
          ],
        },
        'Reply with attachment',
        mailId,
        'idem-wave4-reply-att-1',
      );
      await records.approveAction(proposal.id, proposal.action_hash, 'idem-wave4-approve-att-1');

      const sentMessages: OutgoingMessage[] = [];
      const mockSender: MailSender = {
        isSendAsVerified: () => true,
        send: async (msg) => {
          sentMessages.push(msg);
          return { messageId: msg.messageId ?? '<sent-1@nambox.local>', accepted: msg.to };
        },
        findSentCopy: async () => null,
      };
      const runner = new MailActionRunner({
        sql,
        tenantId,
        writer: { apply: async () => {} },
        sender: mockSender,
        stagedAttachments,
        now: () => fixedNow,
      });

      const report = await runner.runApproved();
      expect(report.committed).toBe(1);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.attachments).toHaveLength(1);
      expect(sentMessages[0]?.attachments?.[0]?.filename).toBe('vendor-invoice.pdf');
      expect(sentMessages[0]?.attachments?.[0]?.content.equals(VALID_PDF)).toBe(true);

      // Staged file MUST be deterministically wiped from disk after commit!
      await expect(stat(join(stagedDir, tenantId, `${staged.attachment_id}.enc`))).rejects.toThrow();
    });
  });
});
