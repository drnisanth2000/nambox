// Wave 4 comprehensive unit & DB tests:
// - R3-16: 4-Layer DPDP/HIPAA-Safe Rolling Context (Layers A-D, DMARC/DKIM gate, SQL PHI exclusion,
//          90-day topic archive, C3 leak check, LiveCodebook coding, /ai/revise & /proposals/run-now)
// - R3-17: Calendar Persistence & RFC 5545 .ics export (CRLF, 75-octet folding, escaping, PHI redaction,
//          record_relations edge, no due_at double-count in v_lifemap_open_loops)
// - R3-18: Staged Reply Attachments (allowlist, magic bytes, BiDi filename sanitization, 10MiB/18MiB caps,
//          Keyring AES-256-GCM at rest, SHA-256 re-verification, deterministic wipe/sweep,
//          path-scoped 22 MiB listen.ts cap, MailActionRunner send+wipe)
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { LiveCodebook } from '../ai/live/liveCodebook.js';
import type { AuthService } from '../auth/index.js';
import { buildCalendarIcs, formatIcsUtcTimestamp } from '../calendar/ics.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  DEFAULT_STAGED_TTL_MS,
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
import { EventBus } from '../web/events.js';
import { listen } from '../web/listen.js';
import { SessionCache } from '../web/sessionCache.js';
import {
  ContextCardsService,
  ROLLING_CONTEXT_MAX_CHARS,
  RollingContextService,
  hasVerifiedSenderAuth,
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
      // Seed Layer A, B, and C cards idempotently so this test is 100% self-contained when run in isolation.
      await contextCards.saveCard({
        workspace_key: 'company',
        title: 'Company Ops',
        summary: 'Vendor renewals and quarterly audit correspondence belong in Company.',
        pinned_facts: ['Prefer brief confirmations'],
        actor: { id: tenantId, kind: 'owner' },
      });
      const existingPeople = await rollingContext.listPeople();
      if (!existingPeople.some((p) => p.email_addresses.includes('meera.work@synth.example'))) {
        await rollingContext.savePerson({
          display_label: 'Meera Collaborator',
          email_addresses: ['meera.work@synth.example', 'meera.alt@synth.example'],
          role: 'Operations Coordinator',
          projects: ['Annual Audit', 'Vendor Renewal'],
          reply_tone: 'Concise and warm',
          actor: { id: tenantId, kind: 'owner' },
        });
      }
      const existingTopics = await rollingContext.listTopics();
      if (!existingTopics.some((t) => t.title === 'Annual Audit')) {
        await rollingContext.saveTopic({
          title: 'Annual Audit',
          summary: 'FY statutory filing checklist is due end of quarter; keep invoices grouped by vendor.',
          keywords: ['audit', 'invoice', 'renewal'],
          actor: { id: tenantId, kind: 'owner' },
        });
      }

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

      // Major #7: past expires_at rejected with 422; far-future expires_at clamped to DEFAULT_STAGED_TTL_MS
      await expect(
        stagedAttachments.stage(tenantId, {
          filename: 'past.txt',
          bytes: Buffer.from('expired'),
          expiresAt: new Date(fixedNow.getTime() - 1000),
        }),
      ).rejects.toMatchObject({ status: 422, code: 'attachment_expired' });

      const farFuture = await stagedAttachments.stage(tenantId, {
        filename: 'clamped.txt',
        bytes: Buffer.from('bounded ttl'),
        expiresAt: new Date(fixedNow.getTime() + 365 * 86_400_000),
      });
      expect(Date.parse(farFuture.expires_at)).toBeLessThanOrEqual(fixedNow.getTime() + DEFAULT_STAGED_TTL_MS);

      // sweepExpired cleans up expired files AND orphaned .enc files older than DEFAULT_STAGED_TTL_MS (Minor #12)
      const shortLived = await stagedAttachments.stage(tenantId, {
        filename: 'short.txt',
        bytes: Buffer.from('temporary note'),
        expiresAt: new Date(fixedNow.getTime() + 1000),
      });
      const orphanPath = join(stagedDir, tenantId, '00000000-0000-4000-8000-000000000099.enc');
      await writeFile(orphanPath, Buffer.from('orphaned-ciphertext'));
      const ancient = new Date(fixedNow.getTime() - DEFAULT_STAGED_TTL_MS - 60_000);
      await utimes(orphanPath, ancient, ancient);

      const swept = await stagedAttachments.sweepExpired(new Date(fixedNow.getTime() + 5000));
      expect(swept).toBeGreaterThanOrEqual(2);
      await expect(stat(join(stagedDir, tenantId, `${shortLived.attachment_id}.enc`))).rejects.toThrow();
      await expect(stat(orphanPath)).rejects.toThrow();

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
        // 1.5 MiB PDF staged WITHOUT session cookie MUST be rejected at the 1 MiB cap (413, Qodo #6)
        const bigPdf = Buffer.alloc(1.5 * 1024 * 1024, 0x20);
        bigPdf.write('%PDF-1.4\n');
        const unauthForm = new FormData();
        unauthForm.append('file', new Blob([bigPdf], { type: 'application/pdf' }), 'report-1.5mb.pdf');
        const unauthStageRes = await fetch(`${running.url}/api/v1/mail/attachments/stage`, {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin' },
          body: unauthForm,
        });
        expect(unauthStageRes.status).toBe(413);

        // 1.5 MiB PDF staged WITH session cookie to /api/v1/mail/attachments/stage MUST SUCCEED (> 1 MiB, < 22 MiB)
        const form = new FormData();
        form.append('file', new Blob([bigPdf], { type: 'application/pdf' }), 'report-1.5mb.pdf');
        const stageRes = await fetch(`${running.url}/api/v1/mail/attachments/stage`, {
          method: 'POST',
          headers: {
            'sec-fetch-site': 'same-origin',
            cookie: 'nambox_session=synthetic-session-token',
          },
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

    it('adversarial hardening: bogus 401 cookie does not wipe staged files (C#3), stage-from-mail blocks PHI/non-mail (C#4), Layer D excludes vault/spoofed-thread and survives >50 unrelated mails (M#5), activeCodebook decodes person label (m#9), malformed JSON/multipart return 400 (m#10)', async () => {
      // Critical #3: bogus nambox_session cookie returning 401 must NOT wipe staged attachments
      const staged = await stagedAttachments.stage(tenantId, {
        filename: 'keep-me.pdf',
        bytes: VALID_PDF,
      });
      const fakeAuth = {
        verifySession: async () => null,
      } as unknown as AuthService;
      const authApp = createApp({
        tenantId,
        records,
        auth: fakeAuth,
        stagedAttachments,
      });
      const bogusRes = await authApp.request('/api/v1/account', {
        headers: { cookie: 'nambox_session=bogus-attacker-cookie-value' },
      });
      expect(bogusRes.status).toBe(401);
      // Staged attachment MUST still exist and verify cleanly!
      const stillThere = await stagedAttachments.readAndVerify(tenantId, staged.attachment_id, staged.sha256);
      expect(stillThere.content.equals(VALID_PDF)).toBe(true);
      await stagedAttachments.wipe(tenantId, [staged.attachment_id]);

      // Critical #4: stage-from-mail rejects non-mail (404) and PHI/protected mail (403) BEFORE calling fetchMailAttachment
      const ownerActor = { id: tenantId, kind: 'owner' as const };
      const { nonMailId, phiMailId } = await withTenant(sql, tenantId, async (tx) => {
        const noteRec = await createRecord(tx, tenantId, {
          kind: 'note',
          actor: ownerActor,
          source: 'owner_edit',
          action: 'note.created',
          content: { fields: { title: 'Private note' }, body: 'body', attachments: [], trashed: false },
        });
        const phiRec = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Patient scan',
              sender: 'lab@clinic-synth.example',
              sensitivity: 'phi',
              patient_classified: true,
              gmail: { gmail_id: 'gm-phi-att' },
              attachments: [{ id: 'phi-att-1', name: 'scan.pdf', sha256: sha256(VALID_PDF) }],
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
        return { nonMailId: noteRec.recordId, phiMailId: phiRec.recordId };
      });

      let fetchCalls = 0;
      const stageApp = createApp({
        tenantId,
        records,
        rollingContext,
        stagedAttachments,
        fetchMailAttachment: async () => {
          fetchCalls += 1;
          return VALID_PDF;
        },
      });

      const nonMailStage = await stageApp.request('/api/v1/mail/attachments/stage-from-mail', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: nonMailId, attachment_id: 'phi-att-1' }),
      });
      expect(nonMailStage.status).toBe(404);
      expect(fetchCalls).toBe(0);

      const phiStage = await stageApp.request('/api/v1/mail/attachments/stage-from-mail', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: phiMailId, attachment_id: 'phi-att-1' }),
      });
      expect(phiStage.status).toBe(403);
      expect(fetchCalls).toBe(0);

      // Minor #10: malformed JSON on /context-cards/topics and malformed multipart on /mail/attachments/stage return 400
      const badJsonRes = await stageApp.request('/api/v1/context-cards/topics', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{not-valid-json',
      });
      expect(badJsonRes.status).toBe(400);

      const badMultipartRes = await stageApp.request('/api/v1/mail/attachments/stage', {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=broken',
          'sec-fetch-site': 'same-origin',
        },
        body: 'not-a-valid-multipart-body',
      });
      expect(badMultipartRes.status).toBe(400);

      // Major #5 & Minor #9: vault/telemetry_excluded excluded from Layer D, spoofed same-thread gated off,
      // >50 newer unrelated emails do NOT truncate collaborator history, and activeCodebook decodes person label
      const { spoofedThreadMailId, verifiedTargetMailId } = await withTenant(sql, tenantId, async (tx) => {
        // Older verified mail from Meera's alt address with unique summary
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Older collaborator milestone',
              sender: 'meera.alt@synth.example',
              thread_id: 'thr-hardened-55',
              auth_dmarc: 'pass',
              kept_summary: 'SURVIVED_OVER_50_UNRELATED_EMAILS_SUMMARY',
            },
            body: 'Milestone details.',
            attachments: [],
            trashed: false,
          },
        });
        // Vault & telemetry_excluded mails in same thread — MUST be excluded!
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Vault secret',
              sender: 'meera.work@synth.example',
              thread_id: 'thr-hardened-55',
              auth_dmarc: 'pass',
              sensitivity: 'vault',
              kept_summary: 'SECRET_VAULT_NEVER_LEAK',
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Excluded telemetry mail',
              sender: 'meera.work@synth.example',
              thread_id: 'thr-hardened-55',
              auth_dmarc: 'pass',
              telemetry_excluded: true,
              kept_summary: 'SECRET_TELEMETRY_EXCLUDED_NEVER_LEAK',
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
        // Insert 55 newer unrelated verified emails to ensure SQL filters personEmails BEFORE LIMIT
        for (let i = 0; i < 55; i += 1) {
          await createRecord(tx, tenantId, {
            kind: 'mail',
            actor: ownerActor,
            source: 'import',
            action: 'mail.import',
            content: {
              fields: {
                title: `Unrelated newsletter ${i}`,
                sender: `unrelated-${i}@other-synth.example`,
                auth_dmarc: 'pass',
                kept_summary: `Unrelated noise ${i}`,
              },
              body: 'Noise',
              attachments: [],
              trashed: false,
            },
          });
        }

        // Spoofed mail with same thread_id but auth_dmarc: 'fail' — MUST NOT pull Layer D thread history!
        const spoofed = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Spoofed thread hijack',
              sender: 'attacker@evil-synth.example',
              thread_id: 'thr-hardened-55',
              auth_dmarc: 'fail',
              auth_dkim: 'fail',
            },
            body: 'Hijacking thread.',
            attachments: [],
            trashed: false,
          },
        });

        // Verified mail from Meera's primary email (different thread_id, testing personEmails SQL filter past 55 noise mails)
        const target = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Checking status',
              sender: 'meera.work@synth.example',
              auth_dmarc: 'pass',
              workspace_tags: ['company'],
            },
            body: 'Checking milestone status.',
            attachments: [],
            trashed: false,
          },
        });
        return { spoofedThreadMailId: spoofed.recordId, verifiedTargetMailId: target.recordId };
      });

      // Spoofed same-thread mail gets ZERO Layer D history
      const spoofedRec = await records.getRecord(spoofedThreadMailId);
      const spoofedCtx = await rollingContext.buildForMail({ mailRecord: spoofedRec });
      expect(spoofedCtx.layersUsed).not.toContain('D');
      expect(spoofedCtx.contextBlock).not.toContain('SURVIVED_OVER_50_UNRELATED_EMAILS_SUMMARY');

      // Verified collaborator mail finds history past 55 unrelated emails, excludes vault & telemetry_excluded,
      // AND activeCodebook decodes the collaborator's display_label back cleanly (Minor #9)!
      const targetRec = await records.getRecord(verifiedTargetMailId);
      const cb = new LiveCodebook();
      try {
        const targetCtx = await rollingContext.buildForMail({ mailRecord: targetRec, codebook: cb });
        expect(targetCtx.layersUsed).toContain('B');
        expect(targetCtx.layersUsed).toContain('D');
        expect(targetCtx.contextBlock).toContain('SURVIVED_OVER_50_UNRELATED_EMAILS_SUMMARY');
        expect(targetCtx.contextBlock).not.toContain('SECRET_VAULT_NEVER_LEAK');
        expect(targetCtx.contextBlock).not.toContain('SECRET_TELEMETRY_EXCLUDED_NEVER_LEAK');
        expect(targetCtx.contextBlock).not.toContain('Meera Collaborator');

        const tokenMatch = /Contact: (\[NB_C_[0-9A-F]{4}\])/.exec(targetCtx.contextBlock);
        expect(tokenMatch?.[1]).toBeTruthy();
        const decoded = cb.decodeOwnerText(`Reply to ${tokenMatch![1]} shortly.`);
        expect(decoded.hasUnknownTokens).toBe(false);
        expect(decoded.text).toBe('Reply to Meera Collaborator shortly.');
      } finally {
        cb.wipe();
      }
    });

    it('PR #190 CodeRabbit/Qodo hardening: edited_prompt stripping, resummarize layer clear, vault calendar & impossible date rejection, explicit DKIM alignment, short person labels, scoped record.erased preserving approved actions, hashless stage-from-mail, expired SessionCache wipe, and 10-file cap', async () => {
      // 1. Explicit auth_dkim_aligned === true requirement & 4-digit ICS year padding
      expect(hasVerifiedSenderAuth({ auth_dkim: 'pass' })).toBe(false);
      expect(hasVerifiedSenderAuth({ auth_dkim: 'pass', auth_dkim_aligned: false })).toBe(false);
      expect(hasVerifiedSenderAuth({ auth_dkim: 'pass', auth_dkim_aligned: true })).toBe(true);
      expect(hasVerifiedSenderAuth({ auth_dmarc: 'pass' })).toBe(true);
      expect(formatIcsUtcTimestamp('0099-01-05T08:00:00Z')).toBe('00990105T080000Z');

      // 2. Short 2-char person display_label ("Li") is Codebook-encoded & unverified same-thread history is excluded
      const ownerActor = { id: tenantId, kind: 'owner' as const };
      await rollingContext.savePerson({
        display_label: 'Li',
        email_addresses: ['li.ops@synth.example'],
        role: 'Ops Lead',
        actor: ownerActor,
      });
      const { liMailId, vaultMailId, hashlessMailId } = await withTenant(sql, tenantId, async (tx) => {
        // Unverified spoofed mail in same thread — MUST be excluded from Layer D
        await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Spoofed thread entry',
              sender: 'spoof@evil-synth.example',
              thread_id: 'thr-li-verify-1',
              auth_dmarc: 'fail',
              kept_summary: 'SPOOFED_THREAD_SUMMARY_MUST_NOT_APPEAR',
            },
            body: 'Spoofed.',
            attachments: [],
            trashed: false,
          },
        });
        const liMail = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Ops schedule update',
              sender: 'Li <li.ops@synth.example>',
              thread_id: 'thr-li-verify-1',
              auth_dkim: 'pass',
              auth_dkim_aligned: true,
              workspace_tags: ['company'],
            },
            body: 'Please confirm schedule.',
            attachments: [],
            trashed: false,
          },
        });
        // Vault-sensitivity mail with NO fields_enc — calendar MUST still treat as protected
        const vaultMail = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Vault document',
              sender: 'vault@synth.example',
              sensitivity: 'vault',
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
        // Normal imported mail whose attachment metadata has { name, size, type } without a sha256 hash
        const hashlessMail = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Receipt without hash',
              sender: 'billing@synth.example',
              to: ['owner@clinic-synth.example'],
              gmail: { gmail_id: 'gm-hashless-1' },
              attachments: [{ name: 'receipt.pdf', size: VALID_PDF.byteLength, type: 'application/pdf' }],
            },
            body: 'Receipt attached.',
            attachments: [],
            trashed: false,
          },
        });
        return {
          liMailId: liMail.recordId,
          vaultMailId: vaultMail.recordId,
          hashlessMailId: hashlessMail.recordId,
        };
      });

      const liRec = await records.getRecord(liMailId);
      const liCtx = await rollingContext.buildForMail({ mailRecord: liRec });
      expect(liCtx.layersUsed).toContain('B');
      expect(liCtx.contextBlock).not.toContain('Contact: Li ');
      expect(liCtx.contextBlock).not.toContain('SPOOFED_THREAD_SUMMARY_MUST_NOT_APPEAR');

      // 3. Calendar: impossible date 2027-02-30 rejected (422) and sensitivity='vault' source mail treated as protected
      const eventBus = new EventBus();
      let capturedFetchArgs: { attachmentHash?: string; attachmentName?: string } | null = null;
      const app = createApp({
        tenantId,
        records,
        rollingContext,
        calendar: { sql, tenantId, now: () => fixedNow },
        stagedAttachments,
        eventBus,
        fetchMailAttachment: async (req) => {
          capturedFetchArgs = {
            ...(req.attachmentHash ? { attachmentHash: req.attachmentHash } : {}),
            ...(req.attachmentName ? { attachmentName: req.attachmentName } : {}),
          };
          return req.attachmentName === 'receipt.pdf' ? VALID_PDF : null;
        },
      });

      const impossibleDateRes = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Impossible Date',
          event_start_at: '2027-02-30T10:00:00Z',
        }),
      });
      expect(impossibleDateRes.status).toBe(422);

      const vaultCalRes = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Vault Meeting',
          event_start_at: '2027-01-15T10:00:00Z',
          source_mail_id: vaultMailId,
        }),
      });
      expect(vaultCalRes.status).toBe(201);
      const vaultCal = await vaultCalRes.json() as { is_phi: boolean; gcal_disabled: boolean; title: string };
      expect(vaultCal.is_phi).toBe(true);
      expect(vaultCal.gcal_disabled).toBe(true);
      expect(vaultCal.title).toBe('Private Appointment');

      // 4. AI routes: edited_prompt + include_rolling_context=false strips <HISTORICAL_CONTEXT_DATA> & sets context_layers_used=[]
      //    and /ai/resummarize clears stale context_layers_used to []
      const reviseStripRes = await app.request('/api/v1/ai/revise', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: liMailId,
          instruction: 'Keep short',
          include_rolling_context: false,
          edited_prompt: '<HISTORICAL_CONTEXT_DATA>\n[Layer A - Workspace]\nOld ctx\n</HISTORICAL_CONTEXT_DATA>\n<EMAIL_DATA>\nSubject: Ops\n</EMAIL_DATA>',
        }),
      });
      expect(reviseStripRes.status).toBe(200);
      const reviseStripBody = await reviseStripRes.json() as { redacted_prompt: string; context_layers_used: string[] };
      expect(reviseStripBody.redacted_prompt).not.toContain('<HISTORICAL_CONTEXT_DATA>');
      expect(reviseStripBody.context_layers_used).toEqual([]);

      // First revise WITH rolling context so ai_suggestion.context_layers_used is non-empty, then resummarize clears it
      const reviseWithCtx = await app.request('/api/v1/ai/revise', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: liMailId, instruction: 'Keep short', include_rolling_context: true }),
      });
      expect(reviseWithCtx.status).toBe(200);
      const resummRes = await app.request('/api/v1/ai/resummarize', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: liMailId, retention: 'summary' }),
      });
      expect(resummRes.status).toBe(200);
      const refreshedLi = await records.getRecord(liMailId);
      const refreshedAi = JSON.parse(String(refreshedLi.current.fields.ai_suggestion)) as { context_layers_used?: string[] };
      expect(refreshedAi.context_layers_used).toEqual([]);

      // 5. stage-from-mail works without hash (passes attachmentName, attachmentHash undefined)
      const hashlessStageRes = await app.request('/api/v1/mail/attachments/stage-from-mail', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: hashlessMailId, attachment_id: 'receipt.pdf' }),
      });
      expect(hashlessStageRes.status).toBe(201);
      expect(capturedFetchArgs).toEqual({ attachmentName: 'receipt.pdf' });
      const hashlessStaged = await hashlessStageRes.json() as {
        attachment_id: string;
        filename: string;
        sha256: string;
        size_bytes: number;
        mime: string;
      };

      // 6. Scoped record.erased wipes ONLY attachments linked to the erased record and preserves approved queued actions
      const otherStaged = await stagedAttachments.stage(tenantId, {
        filename: 'other-mail.pdf',
        bytes: VALID_PDF,
        sourceRecordId: liMailId,
      });
      const approvedStaged = await stagedAttachments.stage(tenantId, {
        filename: 'approved-outbox.pdf',
        bytes: VALID_PDF,
        sourceRecordId: hashlessMailId,
      });
      const approvedProp = await records.createActionProposal(
        'mail.reply',
        {
          mail_id: hashlessMailId,
          from_address: 'owner@clinic-synth.example',
          to: ['billing@synth.example'],
          subject: 'Re: Receipt',
          body: 'Confirmed.',
          attachments: [
            {
              id: approvedStaged.attachment_id,
              filename: approvedStaged.filename,
              sha256: approvedStaged.sha256,
              size_bytes: approvedStaged.size_bytes,
              mime: approvedStaged.mime,
            },
          ],
        },
        'Approved reply with attachment',
        hashlessMailId,
        'idem-wave4-preserve-approved-1',
      );
      await records.approveAction(approvedProp.id, approvedProp.action_hash, 'idem-wave4-preserve-approved-ok');

      // Publish record.erased for hashlessMailId -> wipes hashlessStaged, preserves otherStaged (different record) & approvedStaged (approved queued action)
      eventBus.publish('record.erased', hashlessMailId, tenantId);
      await new Promise((r) => setTimeout(r, 50));
      await expect(stat(join(stagedDir, tenantId, `${hashlessStaged.attachment_id}.enc`))).rejects.toThrow();
      await expect(stat(join(stagedDir, tenantId, `${otherStaged.attachment_id}.enc`))).resolves.toBeTruthy();
      await expect(stat(join(stagedDir, tenantId, `${approvedStaged.attachment_id}.enc`))).resolves.toBeTruthy();

      // 7. Expired SessionCache entry triggers cleanup on 401 while still preserving approvedStaged
      let clockMs = fixedNow.getTime();
      const expiringCache = new SessionCache({ now: () => clockMs, ttlMs: 1000 });
      expiringCache.set('expired-token-1', {
        id: 'sess-1',
        passkeyId: 'pk-1',
        deviceName: 'Test Mac',
        createdAt: new Date(clockMs).toISOString(),
        expiresAt: new Date(clockMs + 500).toISOString(),
      });
      clockMs += 1000; // advance past expiry
      const expiredAuthApp = createApp({
        tenantId,
        records,
        auth: { verifySession: async () => null } as unknown as AuthService,
        sessionCache: expiringCache,
        stagedAttachments,
      });
      const expRes = await expiredAuthApp.request('/api/v1/account', {
        headers: { cookie: 'nambox_session=expired-token-1' },
      });
      expect(expRes.status).toBe(401);
      await new Promise((r) => setTimeout(r, 50));
      // Unattached draft `otherStaged` is wiped on expired session, while `approvedStaged` is preserved!
      await expect(stat(join(stagedDir, tenantId, `${otherStaged.attachment_id}.enc`))).rejects.toThrow();
      await expect(stat(join(stagedDir, tenantId, `${approvedStaged.attachment_id}.enc`))).resolves.toBeTruthy();
      await stagedAttachments.wipe(tenantId, [approvedStaged.attachment_id]);
    });

    it('PR #190 re-review hardening: reclassified PHI source mail redacts calendar/ics (M#1), DB error aborts wipe (M#2), stage-from-mail passes attachmentIndex (M#3), runner preserves shared attachments (m#5), and DB-expired session evicted from cache triggers cleanup (m#7)', async () => {
      const ownerActor = { id: tenantId, kind: 'owner' as const };
      // 1. Create a normal mail & calendar event, then reclassify the source mail to PHI
      const { reclassMailId, reclassVersionId } = await withTenant(sql, tenantId, async (tx) => {
        const m = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: { title: 'Initial normal mail', sender: 'desk@synth.example' },
            body: 'Appointment tomorrow.',
            attachments: [],
            trashed: false,
          },
        });
        return { reclassMailId: m.recordId, reclassVersionId: m.versionId };
      });

      let capturedIndexArgs: { attachmentIndex?: number; attachmentName?: string } | null = null;
      const app = createApp({
        tenantId,
        records,
        calendar: { sql, tenantId, now: () => fixedNow },
        stagedAttachments,
        fetchMailAttachment: async (req) => {
          capturedIndexArgs = {
            ...(req.attachmentIndex !== undefined ? { attachmentIndex: req.attachmentIndex } : {}),
            ...(req.attachmentName ? { attachmentName: req.attachmentName } : {}),
          };
          return VALID_PDF;
        },
      });

      const calCreate = await app.request('/api/v1/calendar/events', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Follow-up Meeting',
          event_start_at: '2027-03-10T09:00:00Z',
          event_location: 'Clinic Wing B',
          event_notes: 'Discuss lab follow-up',
          source_mail_id: reclassMailId,
        }),
      });
      expect(calCreate.status).toBe(201);
      const createdCal = await calCreate.json() as { id: string; is_phi: boolean };
      expect(createdCal.is_phi).toBe(false);

      // Reclassify source mail to PHI via new version (mirrors Patient toggle)
      await withTenant(sql, tenantId, async (tx) => {
        await changeRecord(tx, tenantId, {
          recordId: reclassMailId,
          baseVersionId: reclassVersionId,
          actor: ownerActor,
          source: 'owner_edit',
          action: 'patient.classified',
          content: {
            fields: {
              title: 'Initial normal mail',
              sender: 'desk@synth.example',
              sensitivity: 'phi',
              patient_classified: true,
            },
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      });

      // GET /calendar/events and GET /calendar/events/:id/ics MUST now redact & disable GCal!
      const listedAfter = await app.request('/api/v1/calendar/events');
      const listedBody = await listedAfter.json() as {
        events: Array<{ id: string; is_phi: boolean; gcal_disabled: boolean; title: string; event_notes: string; event_location: string | null }>;
      };
      const foundEv = listedBody.events.find((e) => e.id === createdCal.id);
      expect(foundEv?.is_phi).toBe(true);
      expect(foundEv?.gcal_disabled).toBe(true);
      expect(foundEv?.title).toBe('Private Appointment');
      expect(foundEv?.event_notes).toBe('');
      expect(foundEv?.event_location).toBeNull();

      const icsAfter = await app.request(`/api/v1/calendar/events/${createdCal.id}/ics`);
      expect(icsAfter.status).toBe(200);
      const icsText = await icsAfter.text();
      expect(icsText).toContain('SUMMARY:Private Appointment\r\n');
      expect(icsText).toContain('DESCRIPTION:\r\n');
      expect(icsText).not.toContain('Follow-up Meeting');
      expect(icsText).not.toContain('Clinic Wing B');

      // 2. stage-from-mail preserves exact attachmentIndex for duplicate filenames (Major #3)
      const dupMailId = await withTenant(sql, tenantId, async (tx) => {
        const m = await createRecord(tx, tenantId, {
          kind: 'mail',
          actor: ownerActor,
          source: 'import',
          action: 'mail.import',
          content: {
            fields: {
              title: 'Two invoices with same filename',
              sender: 'billing@synth.example',
              gmail: { gmail_id: 'gm-dup-att' },
              attachments: [
                { name: 'invoice.pdf', size: 100, type: 'application/pdf' },
                { name: 'invoice.pdf', size: 200, type: 'application/pdf' },
              ],
            },
            body: 'Two invoices attached.',
            attachments: [],
            trashed: false,
          },
        });
        return m.recordId;
      });
      const dupStageRes = await app.request('/api/v1/mail/attachments/stage-from-mail', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: dupMailId, attachment_id: '1' }),
      });
      expect(dupStageRes.status).toBe(201);
      expect(capturedIndexArgs).toEqual({ attachmentIndex: 1, attachmentName: 'invoice.pdf' });
      const dupStaged = await dupStageRes.json() as { attachment_id: string };

      // 3. DB error in listActionProposals aborts destructive wipe on logout/401 (Major #2)
      const failingRecords = {
        ...records,
        listActionProposals: async () => {
          throw new Error('transient DB error');
        },
      } as unknown as ServerApi;
      const failSafeApp = createApp({
        tenantId,
        records: failingRecords,
        auth: {
          verifySession: async () => null,
          hasExpiredSession: async () => true,
        } as unknown as AuthService,
        stagedAttachments,
      });
      const dbErrRes = await failSafeApp.request('/api/v1/account', {
        headers: { cookie: 'nambox_session=evicted-expired-token' },
      });
      expect(dbErrRes.status).toBe(401);
      await new Promise((r) => setTimeout(r, 50));
      // Staged file MUST NOT be wiped when DB lookup failed!
      await expect(stat(join(stagedDir, tenantId, `${dupStaged.attachment_id}.enc`))).resolves.toBeTruthy();

      // 4. DB-expired session evicted from SessionCache DOES trigger cleanup when DB succeeds (Minor #7)
      const dbExpiredApp = createApp({
        tenantId,
        records,
        auth: {
          verifySession: async () => null,
          hasExpiredSession: async (tok: string | null) => tok === 'evicted-expired-token',
        } as unknown as AuthService,
        stagedAttachments,
      });
      const okExpRes = await dbExpiredApp.request('/api/v1/account', {
        headers: { cookie: 'nambox_session=evicted-expired-token' },
      });
      expect(okExpRes.status).toBe(401);
      await new Promise((r) => setTimeout(r, 50));
      await expect(stat(join(stagedDir, tenantId, `${dupStaged.attachment_id}.enc`))).rejects.toThrow();

      // 5. MailActionRunner preserves a staged attachment still referenced by another pending/approved proposal (Minor #5)
      const sharedStaged = await stagedAttachments.stage(tenantId, {
        filename: 'shared.pdf',
        bytes: VALID_PDF,
      });
      const attParam = {
        id: sharedStaged.attachment_id,
        filename: sharedStaged.filename,
        sha256: sharedStaged.sha256,
        size_bytes: sharedStaged.size_bytes,
        mime: sharedStaged.mime,
      };
      const p1 = await records.createActionProposal(
        'mail.reply',
        {
          mail_id: dupMailId,
          from_address: 'owner@clinic-synth.example',
          to: ['billing@synth.example'],
          subject: 'Re: Shared 1',
          body: 'Copy 1.',
          attachments: [attParam],
        },
        'Reply 1 with shared attachment',
        dupMailId,
        'idem-shared-att-1',
      );
      await records.approveAction(p1.id, p1.action_hash, 'idem-shared-att-1-ok');
      // Second pending proposal referencing the same staged attachment
      await records.createActionProposal(
        'mail.reply',
        {
          mail_id: dupMailId,
          from_address: 'owner@clinic-synth.example',
          to: ['billing@synth.example'],
          subject: 'Re: Shared 2',
          body: 'Copy 2.',
          attachments: [attParam],
        },
        'Reply 2 with shared attachment',
        dupMailId,
        'idem-shared-att-2',
      );

      const runner = new MailActionRunner({
        sql,
        tenantId,
        writer: { apply: async () => {} },
        sender: {
          isSendAsVerified: () => true,
          send: async (msg) => ({ messageId: msg.messageId ?? '<shared-1@nambox.local>', accepted: msg.to }),
          findSentCopy: async () => null,
        },
        stagedAttachments,
        now: () => fixedNow,
      });
      await runner.runApproved();
      // Shared attachment MUST still exist because p2 is still pending!
      await expect(stat(join(stagedDir, tenantId, `${sharedStaged.attachment_id}.enc`))).resolves.toBeTruthy();
      await stagedAttachments.wipe(tenantId, [sharedStaged.attachment_id]);
    });
  });
});
