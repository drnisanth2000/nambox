// B5, Clean-up list batch Trash and undo (design §6, decision 226).
// One approved `mail.trash_batch` moves only the exact `mail_ids` bound by its action_hash to
// Gmail Trash (never deletes forever), writes one receipt per mail, records any mail already gone
// in Gmail as "already gone" without failing the rest, and never lets one mail's failure stop the
// rest. Undo (`mail.untrash_batch`) is its own action proposal that requires its own approval.
// Both are blocked by the kill switch.
import type { Sql, TransactionSql } from 'postgres';
import { appendAuditEvent } from '../../db/audit.js';
import type { Json } from '../../db/canonical.js';
import { changeRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { GmailState } from '../in/import.js';
import { MAIL_CLEANUP_TYPES } from '../../../../web/src/api/core/actions.js';
import type { ActionProposal, NamBoxApi } from '../../../../web/src/api/contract.js';
import { GmailRefused, type GmailWriter } from './writer.js';

export { MAIL_CLEANUP_TYPES } from '../../../../web/src/api/core/actions.js';

type CleanupActionType = 'mail.trash_batch' | 'mail.untrash_batch';

export interface PerMailReceipt {
  mail_id: string;
  status: 'committed' | 'already_gone' | 'failed';
  at: string;
  response?: string;
  prior_inbox_state?: string;
}

export interface CleanupRunReport {
  committed: number;
  failed: number;
  heldByKillSwitch: number;
}

interface ActionRow {
  id: string;
  action_type: string;
  params: Record<string, unknown>;
  state: string;
  outcome: string | null;
  receipt: Record<string, unknown> | null;
  about_record_id: string | null;
}

interface MailRow {
  record_id: string;
  version_id: string;
  kind: string;
  fields: { [key: string]: Json };
  body: string;
  attachments: VersionContent['attachments'];
  trashed: boolean;
  isProtected?: boolean;
}

interface PreparedMail {
  mailId: string;
  gmailId: string | null;
  restoreTo: 'INBOX' | '[Gmail]/All Mail';
  restoreInboxState: string;
}

const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class MailCleanupRunner {
  constructor(private readonly o: { sql: Sql; tenantId: string; writer: GmailWriter; now?: () => Date }) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /** Carries out every approved batch Trash / undo proposal that is ready, oldest first. */
  async runApproved(): Promise<CleanupRunReport> {
    const report: CleanupRunReport = { committed: 0, failed: 0, heldByKillSwitch: 0 };
    for (const id of await this.ready()) {
      const result = await this.runOne(id);
      if (result) report[result] += 1;
    }
    return report;
  }

  private async ready(): Promise<string[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        SELECT id FROM action_proposals
        WHERE state = 'approved' AND outcome IS NULL AND action_type = ANY(${[...MAIL_CLEANUP_TYPES]})
        ORDER BY created_at, id`;
      return rows.map((r) => r.id);
    });
  }

  private async runOne(id: string): Promise<keyof CleanupRunReport | null> {
    const conn = await this.o.sql.reserve();
    try {
      const [got] = await conn<{ ok: boolean }[]>`
        SELECT pg_try_advisory_lock(hashtextextended(${`nambox-action:${id}`}, 0)) AS ok`;
      if (!got?.ok) return null;
      try {
        return await this.carryOut(id, conn);
      } finally {
        await conn`SELECT pg_advisory_unlock(hashtextextended(${`nambox-action:${id}`}, 0))`;
      }
    } finally {
      conn.release();
    }
  }

  private async isKillSwitchOn(): Promise<boolean> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      return kill?.is_on === true;
    });
  }

  private async carryOut(
    id: string,
    conn: Awaited<ReturnType<Sql['reserve']>>,
  ): Promise<keyof CleanupRunReport | null> {
    // 1. Short tx: verify approved + kill switch off, and resolve the exact approved mail_ids.
    const prep = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const a = await this.action(tx, id);
      if (!a || a.state !== 'approved' || a.outcome !== null) return { skip: true as const };
      const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      if (kill?.is_on) return { held: true as const };
      const mailIds = Array.isArray(a.params.mail_ids)
        ? a.params.mail_ids.filter((x): x is string => typeof x === 'string')
        : [];
      const priorInboxStateByMailId = new Map<string, string>();
      if (a.action_type === 'mail.untrash_batch') {
        const undoesId = typeof a.params.undoes_action_id === 'string' ? a.params.undoes_action_id : null;
        if (!undoesId || !UUID.test(undoesId)) {
          return { a, invalidReason: 'undo references an invalid batch Trash action' as const };
        }
        const orig = await this.action(tx, undoesId);
        const isValidOrig =
          orig
          && (
            (orig.action_type === 'mail.trash_batch' && orig.outcome !== null)
            || (orig.action_type === 'mail.trash' && orig.outcome === 'committed')
          );
        if (!isValidOrig) {
          return { a, invalidReason: 'undo references an invalid or unsettled Trash action' as const };
        }
        let origMovedIds: Set<string>;
        if (orig.action_type === 'mail.trash') {
          const singleId = typeof orig.params.mail_id === 'string' && orig.params.mail_id.trim()
            ? orig.params.mail_id.trim()
            : (typeof orig.about_record_id === 'string' && orig.about_record_id.trim() ? orig.about_record_id.trim() : null);
          origMovedIds = new Set(singleId ? [singleId] : []);
        } else {
          const origReceipts = Array.isArray(orig.receipt?.receipts)
            ? (orig.receipt!.receipts as Array<{ mail_id?: unknown; status?: unknown; prior_inbox_state?: unknown }>)
            : null;
          if (origReceipts) {
            for (const r of origReceipts) {
              if (typeof r.mail_id === 'string' && typeof r.prior_inbox_state === 'string' && r.prior_inbox_state.trim()) {
                priorInboxStateByMailId.set(r.mail_id, r.prior_inbox_state.trim());
              }
            }
          }
          origMovedIds = new Set(
            origReceipts
              ? origReceipts
                  .filter((r) => r.status === 'committed' && typeof r.mail_id === 'string')
                  .map((r) => r.mail_id as string)
              : Array.isArray(orig.params.mail_ids)
                ? orig.params.mail_ids.filter((x): x is string => typeof x === 'string')
                : [],
          );
        }
        if (mailIds.length === 0 || mailIds.some((mid) => !origMovedIds.has(mid))) {
          return { a, invalidReason: 'undo includes mail not moved by the referenced Trash action' as const };
        }
      }
      const targets: PreparedMail[] = [];
      for (const mailId of mailIds) {
        const mail = await this.mail(tx, mailId);
        if (a.action_type === 'mail.trash_batch' && mail?.isProtected) {
          return { a, invalidReason: 'protected_record_excluded: protected patient, vault, or held records cannot be bulk trashed' as const };
        }
        const ref = mail?.fields.gmail as { gmail_id?: string | null } | undefined;
        const prevLoc = (mail?.fields.gmail_state as { prior_location?: string } | undefined)?.prior_location;
        targets.push({
          mailId,
          gmailId: ref?.gmail_id ?? null,
          restoreTo: prevLoc === 'archived' ? '[Gmail]/All Mail' : 'INBOX',
          restoreInboxState: priorInboxStateByMailId.get(mailId) ?? 'triage',
        });
      }
      return { a, targets };
    });
    if ('skip' in prep) return null;
    if ('held' in prep) return 'heldByKillSwitch';
    if ('invalidReason' in prep) {
      return await this.failBatch(id, prep.invalidReason);
    }

    // Acquire shared per-mail advisory locks in sorted order across Gmail writes and settlement
    // so overlapping batches or single-mail actions cannot race on the same mail.
    const lockedMailIds: string[] = [];
    const uniqueSortedMailIds = [...new Set(prep.targets.map((t) => t.mailId))].sort();
    const restoreToByMailId = new Map<string, 'INBOX' | '[Gmail]/All Mail'>(
      prep.targets.map((t) => [t.mailId, t.restoreTo]),
    );
    const restoreInboxStateByMailId = new Map<string, string>(
      prep.targets.map((t) => [t.mailId, t.restoreInboxState]),
    );
    try {
      for (const mid of uniqueSortedMailIds) {
        const [gotMail] = await conn<{ ok: boolean }[]>`
          SELECT pg_try_advisory_lock(hashtextextended(${`nambox-mail:${mid}`}, 0)) AS ok`;
        if (!gotMail?.ok) return null;
        lockedMailIds.push(mid);
      }

      // 2. Apply Gmail changes mail-by-mail outside any transaction. Re-check kill switch before EVERY mail.
      const receipts: PerMailReceipt[] = [];
      let stoppedByKillSwitch = false;
      for (const target of prep.targets) {
        const at = this.now().toISOString();
        if (stoppedByKillSwitch || await this.isKillSwitchOn()) {
          stoppedByKillSwitch = true;
          receipts.push({ mail_id: target.mailId, status: 'failed', at, response: 'stopped by kill switch' });
          continue;
        }
        if (!target.gmailId) {
          receipts.push({ mail_id: target.mailId, status: 'already_gone', at, response: 'already gone' });
          continue;
        }
        try {
          if (prep.a.action_type === 'mail.trash_batch') {
            await this.o.writer.apply(target.gmailId, { kind: 'trash' });
          } else {
            await this.o.writer.apply(target.gmailId, { kind: 'untrash', to: target.restoreTo });
          }
          receipts.push({ mail_id: target.mailId, status: 'committed', at });
        } catch (e) {
          if (e instanceof GmailRefused && e.code === 'not_found') {
            receipts.push({ mail_id: target.mailId, status: 'already_gone', at, response: 'already gone' });
          } else {
            const response = e instanceof GmailRefused ? e.message : 'Gmail refused the change';
            receipts.push({ mail_id: target.mailId, status: 'failed', at, response });
          }
        }
      }

      return await this.settleBatch(id, receipts, restoreToByMailId, restoreInboxStateByMailId);
    } finally {
      for (let i = lockedMailIds.length - 1; i >= 0; i -= 1) {
        await conn`SELECT pg_advisory_unlock(hashtextextended(${`nambox-mail:${lockedMailIds[i]}`}, 0))`.catch(() => undefined);
      }
    }
  }

  private async failBatch(id: string, reason: string): Promise<'failed' | null> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.o.tenantId} FOR UPDATE`;
      const a = await this.action(tx, id);
      if (!a || a.outcome !== null) return null;
      const at = this.now().toISOString();
      const receipt = { provider: 'gmail', at, response: reason, receipts: [] as Json[] };
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: null,
        actorKind: 'system',
        action: a.action_type,
        outcome: 'failed',
        reason,
        detail: { contract: true, actor: 'owner', record_ids: [], action_proposal_id: a.id },
        receipt,
      });
      await tx`UPDATE action_proposals SET outcome = 'failed', receipt = ${JSON.stringify(receipt)}::text::jsonb
               WHERE id = ${a.id}`;
      return 'failed';
    });
  }

  private async settleBatch(
    id: string,
    receipts: PerMailReceipt[],
    restoreToByMailId: Map<string, 'INBOX' | '[Gmail]/All Mail'>,
    restoreInboxStateByMailId?: Map<string, string>,
  ): Promise<keyof CleanupRunReport | null> {

    // 3. Short tx: record per-mail versions/audit events and settle the batch action once.
    const committedRecordIds = [...new Set(
      receipts.filter((r) => r.status === 'committed' && UUID.test(r.mail_id)).map((r) => r.mail_id),
    )].sort();

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      // Canonical lock order: records (sorted) -> audit_heads -> action_proposals.
      if (committedRecordIds.length > 0) {
        await tx`SELECT id FROM records WHERE id = ANY(${committedRecordIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
      }
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.o.tenantId} FOR UPDATE`;
      const a = await this.action(tx, id);
      if (!a || a.outcome !== null) return null;

      const settledReceipts: PerMailReceipt[] = [];
      for (const item of receipts) {
        const recordId = UUID.test(item.mail_id) ? item.mail_id : null;
        const detail = {
          contract: true,
          actor: 'owner',
          record_ids: recordId ? [recordId] : [],
          action_proposal_id: a.id,
        };
        const perMailReceipt = {
          provider: 'gmail',
          at: item.at,
          mail_id: item.mail_id,
          status: item.status,
          ...(item.response ? { response: item.response } : {}),
        };
        if (item.status === 'committed') {
          const mail = await this.mail(tx, item.mail_id);
          if (mail) {
            const priorInboxState =
              a.action_type === 'mail.trash_batch'
                ? (typeof mail.fields.inbox_state === 'string' && mail.fields.inbox_state.trim()
                    ? mail.fields.inbox_state.trim()
                    : 'triage')
                : undefined;
            const settledPerMailReceipt = priorInboxState
              ? { ...perMailReceipt, prior_inbox_state: priorInboxState }
              : perMailReceipt;
            await changeRecord(tx, this.o.tenantId, {
              recordId: mail.record_id,
              baseVersionId: mail.version_id,
              content: afterBatch(
                a.action_type,
                mail,
                restoreToByMailId.get(item.mail_id),
                restoreInboxStateByMailId?.get(item.mail_id),
              ),
              actor: SYSTEM,
              source: 'approval',
              action: a.action_type,
              audit: { detail, receipt: settledPerMailReceipt },
            });
            settledReceipts.push(
              priorInboxState ? { ...item, prior_inbox_state: priorInboxState } : item,
            );
          } else {
            const goneItem: PerMailReceipt = { mail_id: item.mail_id, status: 'already_gone', at: item.at, response: 'already gone' };
            await appendAuditEvent(tx, this.o.tenantId, {
              actorId: null, actorKind: 'system', action: a.action_type, outcome: 'committed',
              reason: 'already gone', detail, receipt: { ...perMailReceipt, status: 'already_gone', response: 'already gone' },
            });
            settledReceipts.push(goneItem);
          }
        } else if (item.status === 'already_gone') {
          await appendAuditEvent(tx, this.o.tenantId, {
            actorId: null, actorKind: 'system', action: a.action_type, outcome: 'committed',
            reason: 'already gone', detail, receipt: perMailReceipt,
          });
          settledReceipts.push(item);
        } else {
          await appendAuditEvent(tx, this.o.tenantId, {
            actorId: null, actorKind: 'system', action: a.action_type, outcome: 'failed',
            reason: item.response ?? 'Gmail refused the change', detail, receipt: perMailReceipt,
          });
          settledReceipts.push(item);
        }
      }

      const anyFailed = settledReceipts.some((r) => r.status === 'failed');
      const outcome: 'committed' | 'failed' = anyFailed ? 'failed' : 'committed';
      const batchReceipt = {
        provider: 'gmail',
        at: this.now().toISOString(),
        receipts: settledReceipts,
      };
      await tx`UPDATE action_proposals SET outcome = ${outcome}, receipt = ${JSON.stringify(batchReceipt)}::text::jsonb
               WHERE id = ${a.id}`;
      return outcome;
    });
  }

  private async action(tx: TransactionSql, id: string): Promise<ActionRow | undefined> {
    const [row] = await tx<ActionRow[]>`
      SELECT id, action_type, params, state, outcome, receipt, about_record_id
      FROM action_proposals
      WHERE id = ${id} FOR UPDATE`;
    return row;
  }

  private async mail(tx: TransactionSql, mailId: string): Promise<MailRow | undefined> {
    if (!UUID.test(mailId)) return undefined;
    const [row] = await tx<(MailRow & { sensitivity: string; has_fields_enc: boolean; has_body_enc: boolean })[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body, v.attachments, v.trashed,
             v.sensitivity, (v.fields_enc IS NOT NULL) AS has_fields_enc, (v.body_enc IS NOT NULL) AS has_body_enc
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${mailId} AND r.kind = 'mail'`;
    if (!row) return undefined;
    const isProtected = row.sensitivity === 'phi'
      || row.sensitivity === 'vault'
      || row.has_fields_enc
      || row.has_body_enc
      || row.fields.sensitivity === 'phi'
      || row.fields.patient_classified === true
      || (row.fields.held !== undefined && row.fields.held !== null && row.fields.held !== false && row.fields.held !== '');
    return {
      record_id: row.record_id,
      version_id: row.version_id,
      kind: row.kind,
      fields: row.fields,
      body: row.body,
      attachments: row.attachments,
      trashed: row.trashed,
      isProtected,
    };
  }
}

function afterBatch(
  type: string,
  mail: MailRow,
  restoreTo?: 'INBOX' | '[Gmail]/All Mail',
  restoreInboxState?: string,
): VersionContent {
  const fields = mail.fields;
  const prev = (fields.gmail_state as unknown as (GmailState & { prior_location?: string }) | undefined)
    ?? { read: false, starred: false, location: 'in_folder' };
  const next: Record<string, Json> = { ...(prev as unknown as Record<string, Json>) };
  if (type === 'mail.trash_batch') {
    if (prev.location !== 'trash') next.prior_location = prev.location;
    next.location = 'trash';
  } else {
    next.location = restoreTo
      ? (restoreTo === '[Gmail]/All Mail' ? 'archived' : 'in_folder')
      : (prev.prior_location === 'archived' ? 'archived' : 'in_folder');
    delete next.prior_location;
  }
  const nextFields: Record<string, Json> = { ...fields, gmail_state: next };
  if (type === 'mail.trash_batch') {
    nextFields.inbox_state = 'archived';
  } else {
    const restoredState =
      restoreInboxState === 'archived' || restoreInboxState === 'done' || restoreInboxState === 'triage'
        ? restoreInboxState
        : 'triage';
    nextFields.inbox_state = restoredState;
    delete nextFields.snoozed_until;
    delete nextFields.snooze_note;
  }
  return {
    fields: nextFields,
    body: mail.body,
    attachments: mail.attachments,
    trashed: mail.trashed,
  };
}

/**
 * Builds a pending `mail.untrash_batch` action proposal to undo a settled `mail.trash_batch`.
 * Undo is always its own action proposal: it never runs until the owner approves it.
 */
export async function proposeUndoBatchTrash(
  api: NamBoxApi,
  trashActionId: string,
  idempotencyKey: string,
): Promise<ActionProposal> {
  const actions = await api.listActionProposals({ include: 'all' });
  const trash = actions.find((a) => a.id === trashActionId && a.action_type === 'mail.trash_batch');
  if (!trash) throw new Error('batch Trash action not found');
  const receipt = trash.receipt as { receipts?: PerMailReceipt[] } | null;
  if (trash.state !== 'approved' || trash.outcome === null || !Array.isArray(receipt?.receipts)) {
    throw new Error('batch Trash action has not run yet');
  }
  const trashedIds = receipt.receipts.filter((r) => r.status === 'committed').map((r) => r.mail_id);
  if (trashedIds.length === 0) throw new Error('no trashed mails to undo');
  return api.createActionProposal(
    'mail.untrash_batch',
    { mail_ids: trashedIds, undoes_action_id: trash.id },
    'Undo Clean-up batch Trash and restore mails from Gmail Trash',
    null,
    idempotencyKey,
  );
}
