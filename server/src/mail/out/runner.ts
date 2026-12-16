// B3, carrying out approved Gmail changes. An action reaches Gmail only once the owner approved it
// (AGENTS rule 3, §11.8), never while the kill switch is on, and never inside a database transaction:
// the change is made between two short transactions. The result is written once: the action's outcome
// and receipt, its audit event, and — when it succeeded — a new version of the mail record that carries
// that same audit event (design, "Changes made in Gmail itself"). A failed change leaves the record as
// it was.
import type { Sql, TransactionSql } from 'postgres';
import { appendAuditEvent } from '../../db/audit.js';
import type { Json } from '../../db/canonical.js';
import { eraseRecordHistory } from '../../db/erasure.js';
import { changeRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { GmailState } from '../in/import.js';
import { GMAIL_CHANGE_TYPES } from '../../../../web/src/api/core/actions.js';
import { GmailRefused, type GmailChange, type GmailWriter } from './writer.js';

/** The action types this runner carries out, shared with approval. Drafts and sending are B4; batch Trash is B5. */
export { GMAIL_CHANGE_TYPES } from '../../../../web/src/api/core/actions.js';
type ChangeType = 'mail.archive' | 'mail.label_add' | 'mail.label_remove' | 'mail.mark_read' | 'mail.mark_unread'
  | 'mail.trash' | 'mail.delete_forever';

export interface RunReport {
  committed: number;
  failed: number;
  /** Approved, but the kill switch is on: left to wait, nothing sent. */
  heldByKillSwitch: number;
}

interface ActionRow {
  id: string;
  action_type: ChangeType;
  params: Record<string, unknown>;
  state: string;
  outcome: string | null;
  after_failed: boolean;
}

interface MailRow {
  record_id: string;
  version_id: string;
  kind: string;
  fields: { [key: string]: Json };
  body: string;
  attachments: VersionContent['attachments'];
  trashed: boolean;
}

const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class MailActionRunner {
  constructor(private readonly o: { sql: Sql; tenantId: string; writer: GmailWriter; now?: () => Date }) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /** Carries out every approved Gmail change that is ready, oldest first. */
  async runApproved(): Promise<RunReport> {
    const report: RunReport = { committed: 0, failed: 0, heldByKillSwitch: 0 };
    for (const id of await this.ready()) {
      try {
        const result = await this.runOne(id);
        if (result) report[result] += 1;
      } catch {
        // Isolate unexpected per-action errors so one bad row does not abort subsequent approved actions.
        report.failed += 1;
      }
    }
    return report;
  }

  /** Approved, not yet done, and not waiting on an action that has not succeeded yet. */
  private async ready(): Promise<string[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        SELECT a.id FROM action_proposals a
        WHERE a.state = 'approved' AND a.outcome IS NULL AND a.action_type = ANY(${[...GMAIL_CHANGE_TYPES]})
          AND (a.params->>'after_action_id' IS NULL OR EXISTS (
                SELECT 1 FROM action_proposals b
                 WHERE b.id::text = a.params->>'after_action_id'
                   AND (b.outcome IS NOT NULL OR b.state IN ('refused', 'expired', 'superseded')
                        OR (b.state = 'pending' AND b.expires_at <= ${this.now()}))))
        ORDER BY a.created_at, a.id`;
      return rows.map((r) => r.id);
    });
  }

  private async runOne(id: string): Promise<keyof RunReport | null> {
    // One runner per mail and per action, across processes: session locks held while Gmail is changed
    // so two actions on the same mail (e.g. label_add and delete_forever) never race.
    const mailId = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<{ mail_id: string | null }[]>`
        SELECT params->>'mail_id' AS mail_id FROM action_proposals WHERE id = ${id}`;
      return row?.mail_id && UUID.test(row.mail_id) ? row.mail_id : null;
    });

    const conn = await this.o.sql.reserve();
    try {
      const lockKeys = mailId ? [`nambox-mail:${mailId}`, `nambox-action:${id}`] : [`nambox-action:${id}`];
      const acquired: string[] = [];
      try {
        for (const key of lockKeys) {
          const [got] = await conn<{ ok: boolean }[]>`
            SELECT pg_try_advisory_lock(hashtextextended(${key}, 0)) AS ok`;
          if (!got?.ok) return null;
          acquired.push(key);
        }
        return await this.carryOut(id);
      } finally {
        for (const key of acquired.reverse()) {
          await conn`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
        }
      }
    } finally {
      conn.release();
    }
  }

  private async carryOut(id: string): Promise<keyof RunReport | null> {
    // 1. Read what to do, and check the kill switch, just before Gmail is touched.
    const prep = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const a = await this.action(tx, id);
      if (!a || a.state !== 'approved' || a.outcome !== null) return { skip: true as const };
      const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      if (kill?.is_on) return { held: true as const };
      if (a.after_failed) return { a, refusal: 'the action it waited for did not succeed' };
      const mail = await this.mail(tx, a);
      const ref = mail?.fields.gmail as { gmail_id?: string | null } | undefined;
      if (!mail || mail.fields.deleted_for_good === true || !ref?.gmail_id) {
        return { a, refusal: 'this record is not a mail NamBox can find in Gmail' };
      }
      return { a, gmailId: ref.gmail_id };
    });
    if ('skip' in prep) return null;
    if ('held' in prep) return 'heldByKillSwitch';

    // 2. Change Gmail, outside any transaction.
    let error: string | null = 'refusal' in prep ? prep.refusal! : null;
    if (error === null) {
      try {
        await this.o.writer.apply(prep.gmailId!, changeOf(prep.a));
      } catch (e) {
        error = e instanceof GmailRefused ? e.message : 'Gmail refused the change';
      }
    }

    // 3. Write the result once. Retry once on transient serialization/deadlock so a completed Gmail write is not lost.
    const recordId = typeof prep.a.params.mail_id === 'string' && UUID.test(prep.a.params.mail_id)
      ? prep.a.params.mail_id : null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
          // Canonical lock order: records -> audit_heads -> action_proposals (matches changeRecord & ServerApi).
          if (recordId && error === null) {
            await tx`SELECT 1 FROM records WHERE id = ${recordId} FOR NO KEY UPDATE`;
          }
          await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.o.tenantId} FOR UPDATE`;
          const a = await this.action(tx, id);
          if (!a || a.outcome !== null) return null;
          const at = this.now().toISOString();
          const detail = { contract: true, actor: 'owner', record_ids: recordId ? [recordId] : [], action_proposal_id: a.id };
          if (error !== null) {
            const receipt = { provider: 'gmail', at, response: error };
            await appendAuditEvent(tx, this.o.tenantId, {
              actorId: null, actorKind: 'system', action: a.action_type, outcome: 'failed',
              reason: error, detail, receipt,
            });
            await tx`UPDATE action_proposals SET outcome = 'failed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                     WHERE id = ${a.id}`;
            return 'failed';
          }
          const receipt = { provider: 'gmail', at };
          const mail = await this.mail(tx, a);
          if (!mail || (a.action_type !== 'mail.delete_forever' && mail.fields.deleted_for_good === true)) {
            await appendAuditEvent(tx, this.o.tenantId, {
              actorId: null, actorKind: 'system', action: a.action_type, outcome: 'committed',
              detail, receipt,
            });
            await tx`UPDATE action_proposals SET outcome = 'committed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                     WHERE id = ${a.id}`;
            return 'committed';
          }
          await changeRecord(tx, this.o.tenantId, {
            recordId: mail.record_id, baseVersionId: mail.version_id,
            content: after(a, mail), actor: SYSTEM, source: 'approval', action: a.action_type,
            audit: { detail, receipt },
          });
          await tx`UPDATE action_proposals SET outcome = 'committed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                   WHERE id = ${a.id}`;
          if (a.action_type === 'mail.delete_forever') {
            // Decision 246: the older copies go too, through the one audited erasure path; the tombstone stays.
            await eraseRecordHistory(tx, this.o.tenantId, {
              recordId: mail.record_id, actor: SYSTEM, keepCurrent: true, reason: 'deleted_for_good',
            });
          }
          return 'committed';
        });
      } catch (err) {
        const pgCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
        if (attempt === 0 && (pgCode === '40P01' || pgCode === '40001')) continue;
        throw err;
      }
    }
    return null;
  }

  private async action(tx: TransactionSql, id: string): Promise<ActionRow | undefined> {
    const [row] = await tx<ActionRow[]>`
      SELECT a.id, a.action_type, a.params, a.state, a.outcome,
             coalesce(b.outcome = 'failed' OR b.state IN ('refused', 'expired', 'superseded')
                      OR (b.state = 'pending' AND b.expires_at <= ${this.now()}), false) AS after_failed
      FROM action_proposals a
      LEFT JOIN action_proposals b ON b.id::text = a.params->>'after_action_id'
      WHERE a.id = ${id} FOR UPDATE OF a`;
    return row;
  }

  private async mail(tx: TransactionSql, a: ActionRow): Promise<MailRow | undefined> {
    const id = a.params.mail_id;
    if (typeof id !== 'string' || !UUID.test(id)) return undefined;
    const [row] = await tx<MailRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body, v.attachments, v.trashed
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${id} AND r.kind = 'mail'`;
    return row;
  }
}

function changeOf(a: ActionRow): GmailChange {
  switch (a.action_type) {
    case 'mail.archive': return { kind: 'archive' };
    case 'mail.label_add': return { kind: 'label_add', label: String(a.params.label) };
    case 'mail.label_remove': return { kind: 'label_remove', label: String(a.params.label) };
    case 'mail.mark_read': return { kind: 'mark_read' };
    case 'mail.mark_unread': return { kind: 'mark_unread' };
    case 'mail.trash': return { kind: 'trash' };
    case 'mail.delete_forever': return { kind: 'delete_forever' };
  }
}

/** The record after the change: the same mail, with Gmail's new state. */
function after(a: ActionRow, mail: MailRow): VersionContent {
  const fields = mail.fields;
  const state = { ...((fields.gmail_state as unknown as GmailState | undefined) ?? { read: false, starred: false,
    location: 'in_folder' }) };
  const held = typeof fields.held === 'string';
  const labels = new Set(state.labels ?? []);
  switch (a.action_type) {
    case 'mail.archive': state.location = 'archived'; break;
    case 'mail.trash': state.location = 'trash'; break;
    case 'mail.mark_read': state.read = true; break;
    case 'mail.mark_unread': state.read = false; break;
    case 'mail.label_add': labels.add(String(a.params.label)); break;
    case 'mail.label_remove': labels.delete(String(a.params.label)); break;
    case 'mail.delete_forever': {
      // A tombstone: the record stays, so the mail is never imported again, but its content goes.
      const ref = fields.gmail as { message_key?: string } | undefined;
      return {
        fields: { title: 'Deleted for good', deleted_for_good: true,
          gmail: { message_key: ref?.message_key ?? null }, gmail_state: { location: 'gone' } },
        body: '', attachments: [], trashed: false,
      };
    }
  }
  if (!held && (a.action_type === 'mail.label_add' || a.action_type === 'mail.label_remove')) {
    state.labels = [...labels].sort();
  }
  return { fields: { ...fields, gmail_state: state as unknown as Json }, body: mail.body,
    attachments: mail.attachments, trashed: mail.trashed };
}
