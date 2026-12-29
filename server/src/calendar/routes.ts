// R3-17 (#14, D7, D15, M1): Canonical Calendar Event persistence & RFC 5545 .ics export.
// Stored in canonical `records`/`record_versions` (`kind = 'calendar_event'`, zero new SQL migrations).
// Uses `event_start_at` (NEVER `due_at`) so calendar events never double-count in `v_lifemap_open_loops`.
//
// Routes:
//   GET    /api/v1/calendar/events
//   POST   /api/v1/calendar/events
//   GET    /api/v1/calendar/events/:id/ics
//   DELETE /api/v1/calendar/events/:id
import type { Context, Hono } from 'hono';
import type { Sql } from 'postgres';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, createRecordRelation, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { buildCalendarIcs } from './ics.js';

export const CALENDAR_EVENT_KIND = 'calendar_event' as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLINICAL_PHI_WORKSPACE_RE = /\b(patient|patients|clinical|clinic|medical|vault|phi)\b/i;

export interface CalendarEventView {
  id: string;
  version_id: string;
  title: string;
  event_start_at: string;
  event_end_at: string | null;
  event_location: string | null;
  event_notes: string;
  source_mail_id: string | null;
  is_phi: boolean;
  gcal_disabled: boolean;
  created_at: string;
}

export interface CalendarRouteDeps {
  sql?: Sql;
  tenantId?: string;
  now?: () => Date;
  onRecordChanged?: (recordId?: string) => void;
}

interface StoredEventRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
  sensitivity: string;
  created_at: Date | string;
  src_sensitivity?: string | null;
  src_fields?: Record<string, unknown> | null;
  src_has_fields_enc?: boolean | null;
  src_has_body_enc?: boolean | null;
}

interface SourceMailCheckRow {
  id: string;
  sensitivity: string;
  fields: Record<string, unknown>;
  has_fields_enc: boolean;
  has_body_enc: boolean;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'Calendar persistence is not configured' }, 501);
}

function rowToCalendarEvent(row: StoredEventRow, sourceProtected = false): CalendarEventView {
  const f = row.fields;
  const isPhi = sourceProtected || row.sensitivity === 'phi' || row.sensitivity === 'vault' || f.is_phi === true;
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  return {
    id: row.record_id,
    version_id: row.version_id,
    title: isPhi ? 'Private Appointment' : (typeof f.title === 'string' ? f.title : 'NamBox Event'),
    event_start_at: typeof f.event_start_at === 'string' ? f.event_start_at : createdAt,
    event_end_at: typeof f.event_end_at === 'string' ? f.event_end_at : null,
    event_location: isPhi ? null : (typeof f.event_location === 'string' ? f.event_location : null),
    event_notes: isPhi ? '' : (typeof f.event_notes === 'string' ? f.event_notes : ''),
    source_mail_id: typeof f.source_mail_id === 'string' ? f.source_mail_id : null,
    is_phi: isPhi,
    gcal_disabled: isPhi || f.gcal_disabled === true,
    created_at: createdAt,
  };
}

function isJoinedSourceProtected(row: StoredEventRow): boolean {
  if (!row.src_fields && !row.src_sensitivity && !row.src_has_fields_enc && !row.src_has_body_enc) {
    return false;
  }
  return isSourceMailPhiOrProtected({
    id: typeof row.fields.source_mail_id === 'string' ? row.fields.source_mail_id : '',
    sensitivity: row.src_sensitivity ?? 'normal',
    fields: row.src_fields ?? {},
    has_fields_enc: row.src_has_fields_enc === true,
    has_body_enc: row.src_has_body_enc === true,
  });
}

function isSourceMailPhiOrProtected(row: SourceMailCheckRow): boolean {
  const rowSens = typeof row.sensitivity === 'string' ? row.sensitivity.trim().toLowerCase() : '';
  if (rowSens === 'phi' || rowSens === 'vault' || rowSens === 'patient') return true;
  if (row.has_fields_enc || row.has_body_enc) return true;
  const f = row.fields;
  const fieldSens = typeof f.sensitivity === 'string' ? f.sensitivity.trim().toLowerCase() : '';
  if (fieldSens === 'phi' || fieldSens === 'vault' || fieldSens === 'patient') return true;
  if (f.patient_classified === true || f.is_phi === true) return true;
  if (typeof f.held === 'string' && f.held.trim() !== '') return true;
  if (typeof f.vault === 'string' && f.vault.trim() !== '') return true;
  if (f.vault === true) return true;
  const tags = [
    ...(Array.isArray(f.workspace_tags) ? f.workspace_tags : []),
    ...(Array.isArray(f.workspaces) ? f.workspaces : []),
    ...(Array.isArray(f.tags) ? f.tags : []),
  ];
  for (const t of tags) {
    if (typeof t === 'string' && CLINICAL_PHI_WORKSPACE_RE.test(t)) return true;
  }
  return false;
}

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/;

function parseIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(0);
    probe.setUTCFullYear(year, month - 1, day);
    if (
      probe.getUTCFullYear() !== year
      || probe.getUTCMonth() + 1 !== month
      || probe.getUTCDate() !== day
    ) {
      return null;
    }
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function mountCalendarRoutes(api: Hono, deps: CalendarRouteDeps): void {
  const nowFn = deps.now ?? (() => new Date());

  api.get('/calendar/events', async (c) => {
    if (!deps.sql || !deps.tenantId) return notBuilt(c);
    const nowIso = nowFn().toISOString();
    const events = await withTenant(deps.sql, deps.tenantId, async (tx) => {
      const rows = await tx<StoredEventRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.sensitivity, v.created_at,
               sv.sensitivity AS src_sensitivity,
               sv.fields AS src_fields,
               (sv.fields_enc IS NOT NULL) AS src_has_fields_enc,
               (sv.body_enc IS NOT NULL) AS src_has_body_enc
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        LEFT JOIN records sr
          ON (v.fields->>'source_mail_id') ~ '^[0-9a-fA-F-]{36}$'
         AND sr.id = (v.fields->>'source_mail_id')::uuid
        LEFT JOIN record_versions sv ON sv.id = sr.current_version_id
        WHERE r.kind = ${CALENDAR_EVENT_KIND}
          AND v.trashed = false
        ORDER BY (v.fields->>'event_start_at')::timestamptz ASC, r.id ASC`;
      return rows.map((row) => rowToCalendarEvent(row, isJoinedSourceProtected(row)));
    });
    const upcomingCount = events.filter((e) => e.event_start_at >= nowIso).length;
    return c.json({ events, upcoming_count: upcomingCount });
  });

  api.post('/calendar/events', async (c) => {
    if (!deps.sql || !deps.tenantId) return notBuilt(c);
    let body: Record<string, unknown>;
    try {
      const raw: unknown = await c.req.json();
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return c.json({ code: 'invalid_params', message: 'Request body must be a JSON object' }, 422);
      }
      body = raw as Record<string, unknown>;
    } catch {
      return c.json({ code: 'invalid_json', message: 'Request body must be valid JSON' }, 400);
    }

    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    if (!rawTitle || rawTitle.length > 200) {
      return c.json({ code: 'invalid_params', message: 'title must be between 1 and 200 characters' }, 422);
    }
    const eventStartAt = parseIsoTimestamp(body.event_start_at);
    if (!eventStartAt) {
      return c.json({ code: 'invalid_params', message: 'event_start_at must be a valid ISO-8601 timestamp' }, 422);
    }
    let eventEndAt: string | null = null;
    if (body.event_end_at !== undefined && body.event_end_at !== null && body.event_end_at !== '') {
      eventEndAt = parseIsoTimestamp(body.event_end_at);
      if (!eventEndAt) {
        return c.json({ code: 'invalid_params', message: 'event_end_at must be a valid ISO-8601 timestamp' }, 422);
      }
      if (Date.parse(eventEndAt) < Date.parse(eventStartAt)) {
        return c.json({ code: 'invalid_params', message: 'event_end_at must not be before event_start_at' }, 422);
      }
    }
    const rawLocation = typeof body.event_location === 'string' ? body.event_location.trim() : '';
    if (rawLocation.length > 300) {
      return c.json({ code: 'invalid_params', message: 'event_location must be at most 300 characters' }, 422);
    }
    const rawNotes = typeof body.event_notes === 'string' ? body.event_notes.trim() : '';
    if (rawNotes.length > 2000) {
      return c.json({ code: 'invalid_params', message: 'event_notes must be at most 2000 characters' }, 422);
    }
    let sourceMailId: string | null = null;
    if (body.source_mail_id !== undefined && body.source_mail_id !== null && body.source_mail_id !== '') {
      if (typeof body.source_mail_id !== 'string' || !UUID_RE.test(body.source_mail_id.trim())) {
        return c.json({ code: 'invalid_params', message: 'source_mail_id must be a valid UUID' }, 422);
      }
      sourceMailId = body.source_mail_id.trim().toLowerCase();
    }

    const explicitPhi = body.is_phi === true;
    const actor = { id: deps.tenantId, kind: 'owner' as const };
    const sql = deps.sql;
    const tenantId = deps.tenantId;

    const outcome = await withTenant(sql, tenantId, async (tx) => {
      let isPhi = explicitPhi;
      if (sourceMailId) {
        const [mailRow] = await tx<SourceMailCheckRow[]>`
          SELECT r.id, v.sensitivity, v.fields,
                 (v.fields_enc IS NOT NULL) AS has_fields_enc,
                 (v.body_enc IS NOT NULL) AS has_body_enc
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.id = ${sourceMailId}::uuid
            AND v.trashed = false
          LIMIT 1`;
        if (!mailRow) {
          return { error: { status: 404 as const, code: 'not_found', message: 'Source mail record not found' } };
        }
        if (isSourceMailPhiOrProtected(mailRow)) {
          isPhi = true;
        }
      }

      if (isPhi && rawNotes.length > 0) {
        return {
          error: {
            status: 422 as const,
            code: 'phi_calendar_notes_forbidden',
            message: 'Plaintext event_notes are not allowed on calendar events linked to Patient / PHI mail',
          },
        };
      }

      const storedTitle = isPhi ? 'Private Appointment' : rawTitle;
      const storedLocation = isPhi ? null : (rawLocation || null);
      const storedNotes = isPhi ? '' : rawNotes;

      // IMPORTANT: Store `event_start_at` (NEVER `due_at`) so calendar events do not double-count in v_lifemap_open_loops.
      const fields: Record<string, Json> = {
        title: storedTitle,
        event_start_at: eventStartAt,
        ...(eventEndAt ? { event_end_at: eventEndAt } : {}),
        ...(storedLocation ? { event_location: storedLocation } : {}),
        ...(storedNotes ? { event_notes: storedNotes } : {}),
        ...(sourceMailId ? { source_mail_id: sourceMailId, relation_label: 'calendar_for' } : {}),
        is_phi: isPhi,
        gcal_disabled: isPhi,
        sensitivity: isPhi ? 'phi' : 'normal',
      };

      const content: VersionContent = {
        fields,
        body: storedNotes,
        attachments: [],
        trashed: false,
      };

      const created = await createRecord(tx, tenantId, {
        kind: CALENDAR_EVENT_KIND,
        content,
        actor,
        source: 'owner_edit',
        action: 'calendar_event.created',
        audit: {
          detail: {
            is_phi: isPhi,
            has_source_mail: sourceMailId !== null,
          },
        },
      });

      if (sourceMailId) {
        await createRecordRelation(tx, tenantId, {
          fromRecordId: created.recordId,
          toRecordId: sourceMailId,
          relationType: 'derived_from',
          actor,
        });
      }

      const [savedRow] = await tx<StoredEventRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.sensitivity, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.id = ${created.recordId}::uuid`;

      return { event: rowToCalendarEvent(savedRow!) };
    });

    if ('error' in outcome && outcome.error) {
      return c.json({ code: outcome.error.code, message: outcome.error.message }, outcome.error.status);
    }

    deps.onRecordChanged?.(outcome.event.id);
    return c.json(outcome.event, 201);
  });

  api.get('/calendar/events/:id/ics', async (c) => {
    if (!deps.sql || !deps.tenantId) return notBuilt(c);
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) {
      return c.json({ code: 'not_found', message: 'Calendar event not found' }, 404);
    }
    const row = await withTenant(deps.sql, deps.tenantId, async (tx) => {
      const [found] = await tx<StoredEventRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.sensitivity, v.created_at,
               sv.sensitivity AS src_sensitivity,
               sv.fields AS src_fields,
               (sv.fields_enc IS NOT NULL) AS src_has_fields_enc,
               (sv.body_enc IS NOT NULL) AS src_has_body_enc
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        LEFT JOIN records sr
          ON (v.fields->>'source_mail_id') ~ '^[0-9a-fA-F-]{36}$'
         AND sr.id = (v.fields->>'source_mail_id')::uuid
        LEFT JOIN record_versions sv ON sv.id = sr.current_version_id
        WHERE r.id = ${id}::uuid
          AND r.kind = ${CALENDAR_EVENT_KIND}
          AND v.trashed = false
        LIMIT 1`;
      return found ?? null;
    });
    if (!row) {
      return c.json({ code: 'not_found', message: 'Calendar event not found' }, 404);
    }
    const event = rowToCalendarEvent(row, isJoinedSourceProtected(row));
    const ics = buildCalendarIcs(event, nowFn());
    return new Response(ics, {
      status: 200,
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nambox-event.ics"',
        'Cache-Control': 'no-store',
      },
    });
  });

  api.delete('/calendar/events/:id', async (c) => {
    if (!deps.sql || !deps.tenantId) return notBuilt(c);
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) {
      return c.json({ code: 'not_found', message: 'Calendar event not found' }, 404);
    }
    const actor = { id: deps.tenantId, kind: 'owner' as const };
    const deleted = await withTenant(deps.sql, deps.tenantId, async (tx) => {
      const [existing] = await tx<StoredEventRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.sensitivity, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.id = ${id}::uuid
          AND r.kind = ${CALENDAR_EVENT_KIND}
          AND v.trashed = false
        LIMIT 1`;
      if (!existing) return false;
      await changeRecord(tx, deps.tenantId!, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content: {
          fields: existing.fields as Record<string, Json>,
          body: '',
          attachments: [],
          trashed: true,
        },
        actor,
        source: 'owner_edit',
        action: 'calendar_event.deleted',
      });
      return true;
    });
    if (!deleted) {
      return c.json({ code: 'not_found', message: 'Calendar event not found' }, 404);
    }
    deps.onRecordChanged?.(id);
    return c.json({ ok: true, id });
  });
}
