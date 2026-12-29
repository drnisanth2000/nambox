// B3 & B4, carrying out approved Gmail changes, sends, and drafts. An action reaches Gmail only
// once the owner approved it (AGENTS rule 3, §11.8), never while the kill switch is on, and never
// inside a database transaction: the Gmail/SMTP call runs between two short transactions. The
// result is written once: the action's outcome and receipt, its audit event, and — when it succeeded
// — a new version (or sent mail record) carrying that same audit event. A failed call leaves records
// untouched.
import type { Sql, TransactionSql } from 'postgres';
import type { ActionType } from '../../../../web/src/api/contract.js';
import {
  GMAIL_CHANGE_TYPES, isGmailChange, isMailSend, isMailUnsubscribe,
  MAIL_DRAFT_TYPES, MAIL_SEND_TYPES, MAIL_UNSUBSCRIBE_TYPES,
} from '../../../../web/src/api/core/actions.js';
import { appendAuditEvent } from '../../db/audit.js';
import { uuidv7, type Json } from '../../db/canonical.js';
import { eraseRecordHistory } from '../../db/erasure.js';
import { changeRecord, createRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { GmailState } from '../in/import.js';
import {
  forwardSubject, messageKeyOf, sanitizeMessageId, SmtpRefused,
  type MailSender, type OutgoingMessage, type SentCopy,
} from './send.js';
import {
  executeUnsubscribe, type DnsLookupFn, type UnsubscribeExecutionResult, type UnsubscribeMailContext,
} from './unsubscribe.js';
import {
  MAX_ATTACHMENTS_PER_PROPOSAL,
  MAX_TOTAL_ATTACHMENT_BYTES,
  StagedAttachmentError,
  type StagedAttachmentStore,
} from './stagedAttachments.js';
import {
  GmailRefused, type DraftMessage, type DraftSaved, type GmailChange, type GmailWriter,
} from './writer.js';

/** The action types this runner carries out, shared with approval. Batch Trash is B5. */
export {
  GMAIL_CHANGE_TYPES, MAIL_DRAFT_TYPES, MAIL_SEND_TYPES, MAIL_UNSUBSCRIBE_TYPES,
} from '../../../../web/src/api/core/actions.js';
type ChangeType = 'mail.archive' | 'mail.label_add' | 'mail.label_remove' | 'mail.mark_read' | 'mail.mark_unread'
  | 'mail.trash' | 'mail.delete_forever' | 'mail.unspam';

export interface RunReport {
  committed: number;
  failed: number;
  /** Approved, but the kill switch is on: left to wait, nothing sent. */
  heldByKillSwitch: number;
}

interface ActionRow {
  id: string;
  action_type: ActionType;
  params: Record<string, unknown>;
  action_hash: string;
  state: string;
  outcome: string | null;
  after_failed: boolean;
  after_action_type: string | null;
  after_mail_id: string | null;
}

interface MailRow {
  record_id: string;
  version_id: string;
  kind: string;
  fields: { [key: string]: Json };
  body: string;
  attachments: VersionContent['attachments'];
  trashed: boolean;
  fields_enc: unknown;
  body_enc: Buffer | null;
  sensitivity: string;
}

const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface StagedAttachmentParamRef {
  id: string;
  filename: string;
  sha256: string;
  size_bytes: number;
  mime: string;
}

function parseStagedAttachmentRefs(raw: unknown): StagedAttachmentParamRef[] {
  if (!Array.isArray(raw)) return [];
  const out: StagedAttachmentParamRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.id === 'string'
      && typeof obj.filename === 'string'
      && typeof obj.sha256 === 'string'
      && typeof obj.size_bytes === 'number'
      && typeof obj.mime === 'string'
    ) {
      out.push({
        id: obj.id,
        filename: obj.filename,
        sha256: obj.sha256,
        size_bytes: obj.size_bytes,
        mime: obj.mime,
      });
    }
  }
  return out;
}

export class MailActionRunner {
  constructor(
    private readonly o: {
      sql: Sql;
      tenantId: string;
      writer: GmailWriter;
      sender?: MailSender;
      stagedAttachments?: StagedAttachmentStore;
      fetchImpl?: typeof fetch;
      dnsLookup?: DnsLookupFn;
      blockedHosts?: readonly string[];
      blockedIps?: readonly string[];
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private supportedTypes(): ActionType[] {
    const types: ActionType[] = [...GMAIL_CHANGE_TYPES, ...MAIL_UNSUBSCRIBE_TYPES];
    if (this.o.sender) types.push(...MAIL_SEND_TYPES);
    if (this.o.writer.saveDraft) types.push(...MAIL_DRAFT_TYPES);
    return types;
  }

  /** Carries out every approved Gmail change, send, or draft that is ready, oldest first. */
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
    const types = this.supportedTypes();
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        SELECT a.id FROM action_proposals a
        WHERE a.state = 'approved' AND a.outcome IS NULL AND a.action_type = ANY(${types})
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
    // 1. Read what to do, and check the kill switch, just before Gmail/SMTP is touched.
    const prep = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const a = await this.action(tx, id);
      if (!a || a.state !== 'approved' || a.outcome !== null) return { skip: true as const };
      const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      if (kill?.is_on) return { held: true as const };
      if (a.after_failed) return { a, refusal: 'the action it waited for did not succeed' };
      if (
        a.action_type === 'mail.delete_forever'
        && a.after_action_type === 'pdf.file'
        && a.after_mail_id !== a.params.mail_id
      ) {
        return { a, refusal: 'the filing action it waited for was for a different mail' };
      }
      if (isGmailChange(a.action_type)) {
        if (a.action_type === 'mail.unspam') {
          const mail = typeof a.params.mail_id === 'string' ? await this.mail(tx, a) : undefined;
          const ref = mail?.fields.gmail as { gmail_id?: string | null } | undefined;
          const directGmailId = typeof a.params.gmail_id === 'string' ? a.params.gmail_id.trim() : '';
          const gmailId = ref?.gmail_id ?? (directGmailId || null);
          if (!gmailId) {
            return { a, refusal: 'this Spam Rescue action is missing a Gmail message id' };
          }
          return { a, kind: 'change' as const, gmailId };
        }
        const mail = await this.mail(tx, a);
        const ref = mail?.fields.gmail as { gmail_id?: string | null } | undefined;
        if (!mail || mail.fields.deleted_for_good === true || !ref?.gmail_id) {
          return { a, refusal: 'this record is not a mail NamBox can find in Gmail' };
        }
        return { a, kind: 'change' as const, gmailId: ref.gmail_id };
      }

      if (isMailSend(a.action_type)) {
        if (!this.o.sender) return { a, refusal: 'SMTP sender is not configured' };
        let mail: MailRow | undefined;
        if (a.action_type === 'mail.reply' || a.action_type === 'mail.forward') {
          mail = await this.mail(tx, a);
          if (!mail) return { a, refusal: 'this record is not a mail NamBox can answer or forward' };
        }
        const message = outgoingOf(a, mail);
        const heldReason = typeof mail?.fields.held === 'string' ? mail.fields.held : null;
        return { a, kind: 'send' as const, message, heldReason };
      }

      if (a.action_type === 'mail.save_draft') {
        if (!this.o.writer.saveDraft) return { a, refusal: 'Gmail draft writer is not configured' };
        const orig = typeof a.params.mail_id === 'string' && a.params.mail_id.trim()
          ? await this.mail(tx, a)
          : undefined;
        return { a, kind: 'draft' as const, draft: draftOf(a, orig) };
      }

      if (isMailUnsubscribe(a.action_type)) {
        const mail = await this.mail(tx, a);
        if (!mail || mail.fields.deleted_for_good === true) {
          return { a, refusal: 'this record is not a mail NamBox can unsubscribe from' };
        }
        const ref = mail.fields.gmail as { gmail_id?: string | null } | undefined;
        const rawAttachments = Array.isArray(mail.fields.attachments)
          ? (mail.fields.attachments as Array<{ name?: unknown; type?: unknown }>)
              .filter((att) => typeof att?.name === 'string')
              .map((att) => ({
                name: att.name as string,
                ...(typeof att.type === 'string' ? { type: att.type } : {}),
              }))
          : [];
        const mailCtx: UnsubscribeMailContext = {
          recordId: mail.record_id,
          sender: typeof mail.fields.sender === 'string' ? mail.fields.sender : '',
          subject: typeof mail.fields.title === 'string' ? mail.fields.title : '',
          bodyText: mail.body,
          authDkim: typeof mail.fields.auth_dkim === 'string' ? mail.fields.auth_dkim : null,
          listUnsubscribeUrl: typeof mail.fields.list_unsubscribe_url === 'string' ? mail.fields.list_unsubscribe_url : null,
          listUnsubscribeMailto: typeof mail.fields.list_unsubscribe_mailto === 'string' ? mail.fields.list_unsubscribe_mailto : null,
          listUnsubscribeOneClick: mail.fields.list_unsubscribe_one_click === true,
          listId: typeof mail.fields.list_id === 'string' ? mail.fields.list_id : null,
          gmailId: ref?.gmail_id ?? null,
          attachments: rawAttachments,
          recipientProfile: typeof mail.fields.recipient_profile === 'string' ? mail.fields.recipient_profile : null,
        };
        const targetDomain = typeof a.params.target_domain === 'string' ? a.params.target_domain : '';
        const fromAddress = typeof a.params.from_address === 'string' ? a.params.from_address : null;
        return { a, kind: 'unsubscribe' as const, mailCtx, targetDomain, fromAddress };
      }

      return { skip: true as const };
    });
    if ('skip' in prep) return null;
    if ('held' in prep) return 'heldByKillSwitch';

    // 2. Contact Gmail / SMTP / RFC 8058 endpoint outside any transaction.
    let error: string | null = 'refusal' in prep ? prep.refusal : null;
    let sent: { messageId: string; copy: SentCopy | null; rejected?: string[] } | undefined;
    let draftSaved: DraftSaved | undefined;
    let unsubscribed: UnsubscribeExecutionResult | undefined;
    const stagedRefs = parseStagedAttachmentRefs(prep.a.params.attachments);
    const stagedIds = stagedRefs.map((r) => r.id);

    const resolveVerifiedAttachments = async () => {
      if (stagedRefs.length === 0) return [];
      if (stagedRefs.length > MAX_ATTACHMENTS_PER_PROPOSAL) {
        throw new StagedAttachmentError(
          422,
          'invalid_attachment_type',
          `At most ${MAX_ATTACHMENTS_PER_PROPOSAL} attachments are allowed per email`,
        );
      }
      if (!this.o.stagedAttachments) {
        throw new StagedAttachmentError(422, 'attachment_not_found', 'Staged attachment store is not configured');
      }
      const verified: Array<{ filename: string; content: Buffer; contentType: string }> = [];
      let totalBytes = 0;
      for (const ref of stagedRefs) {
        const payload = await this.o.stagedAttachments.readAndVerify(this.o.tenantId, ref.id, ref.sha256);
        if (
          payload.filename !== ref.filename
          || payload.mime !== ref.mime
          || payload.size_bytes !== ref.size_bytes
        ) {
          throw new StagedAttachmentError(
            422,
            'attachment_hash_mismatch',
            'Staged attachment metadata does not match approved proposal',
          );
        }
        totalBytes += payload.size_bytes;
        if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
          throw new StagedAttachmentError(413, 'attachment_too_large', 'Total attachment size exceeds 18 MiB limit');
        }
        verified.push({
          filename: payload.filename,
          content: payload.content,
          contentType: payload.mime,
        });
      }
      return verified;
    };

    if (error === null) {
      try {
        if (prep.kind === 'change') {
          await this.o.writer.apply(prep.gmailId, changeOf(prep.a));
        } else if (prep.kind === 'send') {
          // Crash-safe reconciliation: check for an already-sent copy with this deterministic Message-ID
          // BEFORE re-verifying send-as, so an alias revoked after SMTP accepted still reconciles cleanly.
          // If the lookup itself fails (IMAP error or rejected SEARCH), leave uncommitted and retryable.
          const deterministicId = prep.message.messageId!;
          let existingCopy: SentCopy | null;
          try {
            existingCopy = await this.o.sender!.findSentCopy(deterministicId);
          } catch {
            return null;
          }
          if (existingCopy) {
            sent = { messageId: existingCopy.messageId, copy: existingCopy };
          } else {
            if (!(await this.o.sender!.isSendAsVerified(prep.message.from))) {
              throw new SmtpRefused('send_as_unverified');
            }
            const verifiedAttachments = await resolveVerifiedAttachments();
            // Re-check the kill switch immediately before SMTP dispatch so a toggle during lookup/decrypt holds the send.
            const heldNow = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
              const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
              return Boolean(kill?.is_on);
            });
            if (heldNow) return 'heldByKillSwitch';
            const messageToSend: OutgoingMessage = verifiedAttachments.length > 0
              ? { ...prep.message, attachments: verifiedAttachments }
              : prep.message;
            const res = await this.o.sender!.send(messageToSend);
            const copy = await this.o.sender!.findSentCopy(res.messageId).catch(() => null);
            sent = {
              messageId: res.messageId,
              copy,
              ...(res.rejected && res.rejected.length > 0 ? { rejected: res.rejected } : {}),
            };
          }
        } else if (prep.kind === 'draft') {
          const verifiedAttachments = await resolveVerifiedAttachments();
          const heldNow = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
            const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
            return Boolean(kill?.is_on);
          });
          if (heldNow) return 'heldByKillSwitch';
          const draftToSave: DraftMessage = verifiedAttachments.length > 0
            ? { ...prep.draft, attachments: verifiedAttachments }
            : prep.draft;
          draftSaved = await this.o.writer.saveDraft!(draftToSave);
        } else if (prep.kind === 'unsubscribe') {
          const heldNow = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
            const [kill] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
            return Boolean(kill?.is_on);
          });
          if (heldNow) return 'heldByKillSwitch';
          unsubscribed = await executeUnsubscribe({
            mail: prep.mailCtx,
            targetDomain: prep.targetDomain,
            actionId: prep.a.id,
            fromAddress: prep.fromAddress,
            writer: this.o.writer,
            ...(this.o.sender ? { sender: this.o.sender } : {}),
            ...(this.o.fetchImpl ? { fetchImpl: this.o.fetchImpl } : {}),
            ...(this.o.dnsLookup ? { dnsLookup: this.o.dnsLookup } : {}),
            ...(this.o.blockedHosts ? { blockedHosts: this.o.blockedHosts } : {}),
            ...(this.o.blockedIps ? { blockedIps: this.o.blockedIps } : {}),
          });
        }
      } catch (e) {
        if (e instanceof GmailRefused && e.code === 'unreachable' && prep.a.action_type === 'mail.delete_forever') {
          // Leave unsettled so the next worker tick retries and reconciles idempotently.
          return null;
        }
        if (e instanceof GmailRefused || e instanceof SmtpRefused || e instanceof StagedAttachmentError) {
          error = e.message;
        } else {
          error = prep.kind === 'send'
            ? 'Gmail refused to send the mail'
            : prep.kind === 'unsubscribe'
              ? 'Unsubscribe execution failed'
              : 'Gmail refused the change';
        }
      }
    }

    // 3. Write the result once. Retry once on transient serialization/deadlock so a completed write is not lost.
    const recordId = typeof prep.a.params.mail_id === 'string' && UUID.test(prep.a.params.mail_id)
      ? prep.a.params.mail_id : null;
    let settledOutcome: keyof RunReport | null = null;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          settledOutcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
          // Canonical lock order: records -> audit_heads -> action_proposals (matches changeRecord & ServerApi).
          if (recordId && error === null && (isGmailChange(prep.a.action_type) || isMailUnsubscribe(prep.a.action_type))) {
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

          if (isGmailChange(a.action_type)) {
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
            } else if (a.action_type === 'mail.trash' && a.params.erase_content === true) {
              // V2-18 / V2-25: Ignore & Bin zero-retention erases historical body/fields while preserving the tombstone.
              await eraseRecordHistory(tx, this.o.tenantId, {
                recordId: mail.record_id, actor: SYSTEM, keepCurrent: true, reason: 'ignored_and_binned',
              });
            }
            return 'committed';
          }

          if (isMailSend(a.action_type) && sent && 'message' in prep) {
            const orig = (a.action_type === 'mail.reply' || a.action_type === 'mail.forward')
              ? await this.mail(tx, a)
              : undefined;
            const heldReason = prep.heldReason ?? (typeof orig?.fields.held === 'string' ? orig.fields.held : null);
            const explicitWorkspace = typeof a.params.workspace === 'string' && a.params.workspace.trim()
              ? a.params.workspace.trim()
              : null;
            // Design §2 & B4: a reply inherits the answered mail's workspace tags; V2-20 compose carries selected workspace.
            const inheritedTags = a.action_type === 'mail.reply' && Array.isArray(orig?.fields.workspace_tags)
              ? orig.fields.workspace_tags.filter((t): t is string => typeof t === 'string')
              : [];
            const tags = explicitWorkspace
              ? [...new Set([...inheritedTags, explicitWorkspace])]
              : inheritedTags;
            const retention = typeof a.params.retention === 'string' ? a.params.retention : 'keep_full_body';
            const waitingDays = typeof a.params.waiting_for_reply_days === 'number' && Number.isInteger(a.params.waiting_for_reply_days)
              ? a.params.waiting_for_reply_days
              : null;
            const dueAt = typeof a.params.due_at === 'string' && a.params.due_at.trim()
              ? a.params.due_at.trim()
              : null;
            const sentRecordId = uuidv7();
            const message = prep.message;
            const sentCopyReceipt: Json = sent.copy
              ? {
                  folder: sent.copy.folder,
                  uid: sent.copy.uid,
                  uid_validity: sent.copy.uidValidity,
                  gmail_id: sent.copy.gmailId,
                  message_id: sent.copy.messageId,
                }
              : null;
            const receipt = {
              provider: 'gmail',
              at,
              message_id: sent.messageId,
              sent_record_id: sentRecordId,
              sent_copy: sentCopyReceipt,
              ...(sent.rejected && sent.rejected.length > 0 ? { rejected_recipients: sent.rejected } : {}),
            };
            const sentDetail = {
              contract: true,
              actor: 'owner',
              record_ids: orig ? [orig.record_id, sentRecordId] : [sentRecordId],
              action_proposal_id: a.id,
            };
            const gmailField: Json = {
              message_key: sent.copy?.messageKey ?? messageKeyOf(sent.messageId),
              message_id: sent.messageId,
              gmail_id: sent.copy?.gmailId ?? null,
              folder: sent.copy?.folder ?? '[Gmail]/Sent Mail',
              uid: sent.copy?.uid ?? null,
              uid_validity: sent.copy?.uidValidity ?? null,
            };
            const gmailState: Json = heldReason
              ? { read: true, starred: false, location: 'in_folder' }
              : { read: true, starred: false, labels: tags, location: 'in_folder' };
            const waitingFields: Record<string, Json> = waitingDays !== null
              ? { waiting_on: 'Waiting for Reply', ...(dueAt ? { due_at: dueAt } : {}) }
              : {};
            const firstBodyLine = message.text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
            const shortSummary = (firstBodyLine ? `${message.subject} — ${firstBodyLine}` : message.subject).slice(0, 180);
            // Never write plaintext patient reply/forward content into plaintext record_versions columns.
            // V2-20: Honor dont_retain (zero body/summary) and keep_short_summary (summary only, no full body).
            const content: VersionContent = heldReason
              ? {
                  fields: {
                    title: 'Sent reply (held)',
                    held: heldReason,
                    sender: message.from,
                    sent_at: at,
                    attachments: [],
                    workspace_tags: tags,
                    ...(orig ? { in_reply_to_record_id: orig.record_id } : {}),
                    gmail: gmailField,
                    gmail_state: gmailState,
                  },
                  body: '',
                  attachments: [],
                  trashed: false,
                }
              : retention === 'dont_retain'
                ? {
                    fields: {
                      title: 'Sent mail (not retained)',
                      sender: message.from,
                      sent_at: at,
                      attachments: [],
                      workspace_tags: tags,
                      retention_mode: 'ephemeral',
                      retention_choice: 'dont_retain',
                      ...waitingFields,
                      ...(orig ? { in_reply_to_record_id: orig.record_id } : {}),
                      gmail: gmailField,
                      gmail_state: gmailState,
                    },
                    body: '',
                    attachments: [],
                    trashed: false,
                  }
                : {
                    fields: {
                      title: message.subject,
                      sender: message.from,
                      to: message.to,
                      ...(message.cc && message.cc.length > 0 ? { cc: message.cc } : {}),
                      sent_at: at,
                      attachments: [],
                      workspace_tags: tags,
                      retention_mode: 'normal',
                      retention_choice: retention,
                      ...(retention === 'keep_short_summary' ? { kept_summary: shortSummary } : {}),
                      ...waitingFields,
                      ...(orig ? { in_reply_to_record_id: orig.record_id } : {}),
                      gmail: gmailField,
                      gmail_state: gmailState,
                    },
                    body: retention === 'keep_short_summary' ? '' : message.text,
                    attachments: [],
                    trashed: false,
                  };
            await createRecord(tx, this.o.tenantId, {
              recordId: sentRecordId,
              kind: 'mail',
              actor: SYSTEM,
              source: 'approval',
              action: a.action_type,
              audit: { detail: sentDetail, receipt },
              content,
            });
            await tx`UPDATE action_proposals SET outcome = 'committed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                     WHERE id = ${a.id}`;
            // Note: `dont_retain` writes a zero-body canonical sent record (`body: ''`, `retention_mode: 'ephemeral'`).
            // Scrubbing `action_proposals.params` for `mail.new`/`mail.reply` (which do not reference `sentRecordId`
            // via `about_record_id` or `params->>'mail_id'`) requires a dedicated `0006_record_erasure.sql` trigger
            // migration and is intentionally deferred to keep GB8 schema-free.
            return 'committed';
          }

          if (a.action_type === 'mail.save_draft' && draftSaved) {
            const receipt = {
              provider: 'gmail',
              at,
              draft: {
                folder: draftSaved.folder,
                uid: draftSaved.uid,
                uid_validity: draftSaved.uidValidity,
                gmail_id: draftSaved.gmailId,
              },
            };
            await appendAuditEvent(tx, this.o.tenantId, {
              actorId: null, actorKind: 'system', action: a.action_type, outcome: 'committed',
              contentHash: a.action_hash, detail, receipt,
            });
            await tx`UPDATE action_proposals SET outcome = 'committed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                     WHERE id = ${a.id}`;
            return 'committed';
          }

          if (isMailUnsubscribe(a.action_type) && unsubscribed) {
            const fp = unsubscribed.mute_fingerprint;
            let muteRuleId: string | null = null;
            if (a.params.create_mute_rule !== false && fp.sender_email) {
              const whenClause: Record<string, Json> = {
                sender: fp.sender_email,
                mail_category: fp.mail_category,
                has_attachment: fp.has_attachment,
                ...(fp.list_id ? { list_id: fp.list_id } : {}),
                ...(fp.subject_pattern && fp.subject_pattern !== '(empty)' ? { subject_pattern: fp.subject_pattern } : {}),
                ...(fp.recipient_profile ? { recipient_profile: fp.recipient_profile } : {}),
              };
              const thenClause: Record<string, Json> = { add_tags: [], action: 'trash' };
              const whenJson = JSON.stringify(whenClause);
              const [existingRule] = await tx<{ id: string }[]>`
                SELECT id FROM rules
                 WHERE enabled = true
                   AND when_clause = ${whenJson}::text::jsonb
                   AND then_clause->>'action' = 'trash'
                 LIMIT 1`;
              if (existingRule) {
                muteRuleId = existingRule.id;
              } else {
                const nowDate = this.now();
                muteRuleId = uuidv7(nowDate.getTime());
                const ruleName = `Mute promo mail from ${fp.sender_email}`;
                await tx`
                  INSERT INTO rules (id, tenant_id, name, source, enabled, when_clause, then_clause, created_at, updated_at)
                  VALUES (${muteRuleId}, ${this.o.tenantId}, ${ruleName}, 'learned', true,
                          ${whenJson}::text::jsonb,
                          ${JSON.stringify(thenClause)}::text::jsonb, ${nowDate}, ${nowDate})`;
              }
            }

            const receipt: Record<string, Json> = {
              provider: 'unsubscribe',
              at,
              tier: unsubscribed.tier,
              target_domain: unsubscribed.target_domain,
              binned_in_gmail: unsubscribed.binned_in_gmail,
              mute_fingerprint: fp.fingerprint_key,
              ...(muteRuleId ? { mute_rule_id: muteRuleId } : {}),
              ...(unsubscribed.http_status !== undefined ? { http_status: unsubscribed.http_status } : {}),
              ...(unsubscribed.mailto_address ? { mailto_address: unsubscribed.mailto_address } : {}),
              ...(unsubscribed.smtp_message_id ? { smtp_message_id: unsubscribed.smtp_message_id } : {}),
              ...(unsubscribed.fallback_reason ? { fallback_reason: unsubscribed.fallback_reason } : {}),
            };
            const mail = await this.mail(tx, a);
            if (mail && mail.fields.deleted_for_good !== true) {
              const prevState = (mail.fields.gmail_state as unknown as (GmailState & { prior_location?: string }) | undefined)
                ?? { read: false, starred: false, location: 'in_folder' };
              const nextState: Record<string, Json> = { ...(prevState as unknown as Record<string, Json>) };
              if (unsubscribed.binned_in_gmail) {
                if (prevState.location !== 'trash') nextState.prior_location = prevState.location;
                nextState.location = 'trash';
              }
              const isEncrypted =
                mail.fields_enc !== null
                || mail.body_enc !== null
                || mail.sensitivity === 'phi'
                || mail.sensitivity === 'vault';
              await changeRecord(tx, this.o.tenantId, {
                recordId: mail.record_id,
                baseVersionId: mail.version_id,
                content: {
                  fields: {
                    ...mail.fields,
                    inbox_state: 'archived',
                    gmail_state: nextState,
                  },
                  body: mail.body,
                  attachments: mail.attachments,
                  trashed: mail.trashed,
                },
                ...(isEncrypted
                  ? {
                      encrypted: {
                        fieldsEnc: mail.fields_enc,
                        bodyEnc: mail.body_enc,
                        sensitivity: (
                          mail.sensitivity === 'phi'
                          || mail.sensitivity === 'vault'
                          || mail.sensitivity === 'sensitive'
                            ? mail.sensitivity
                            : 'normal'
                        ),
                      },
                    }
                  : {}),
                actor: SYSTEM,
                source: 'approval',
                action: a.action_type,
                audit: { detail, receipt },
              });
            } else {
              await appendAuditEvent(tx, this.o.tenantId, {
                actorId: null, actorKind: 'system', action: a.action_type, outcome: 'committed',
                contentHash: a.action_hash, detail, receipt,
              });
            }
            await tx`UPDATE action_proposals SET outcome = 'committed', receipt = ${JSON.stringify(receipt)}::text::jsonb
                     WHERE id = ${a.id}`;
            return 'committed';
          }

          return null;
          });
          break;
        } catch (err) {
          const pgCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
          if (attempt === 0 && (pgCode === '40P01' || pgCode === '40001')) continue;
          throw err;
        }
      }
      return settledOutcome;
    } finally {
      if (stagedIds.length > 0 && this.o.stagedAttachments && (settledOutcome === 'committed' || settledOutcome === 'failed')) {
        try {
          const stillReferenced = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
            const rows = await tx<{ att_id: string }[]>`
              SELECT DISTINCT lower(elem->>'id') AS att_id
              FROM action_proposals a,
                   jsonb_array_elements(
                     CASE WHEN jsonb_typeof(a.params->'attachments') = 'array'
                          THEN a.params->'attachments'
                          ELSE '[]'::jsonb END
                   ) AS elem
              WHERE a.id <> ${prep.a.id}::uuid
                AND a.state IN ('pending', 'approved')
                AND a.outcome IS NULL
                AND elem->>'id' IS NOT NULL`;
            return new Set(rows.map((r) => r.att_id));
          });
          const unreferencedIds = stagedIds.filter((sid) => !stillReferenced.has(sid.trim().toLowerCase()));
          if (unreferencedIds.length > 0) {
            await this.o.stagedAttachments.wipe(this.o.tenantId, unreferencedIds).catch(() => {});
          }
        } catch {
          // If DB lookup fails, skip destructive wipe rather than risking deletion of another live proposal's attachment.
        }
      }
    }
  }

  private async action(tx: TransactionSql, id: string): Promise<ActionRow | undefined> {
    const [row] = await tx<ActionRow[]>`
      SELECT a.id, a.action_type, a.params, a.action_hash, a.state, a.outcome,
             coalesce(b.outcome = 'failed' OR b.state IN ('refused', 'expired', 'superseded')
                      OR (b.state = 'pending' AND b.expires_at <= ${this.now()}), false) AS after_failed,
             b.action_type AS after_action_type,
             b.params->>'mail_id' AS after_mail_id
      FROM action_proposals a
      LEFT JOIN action_proposals b ON b.id::text = a.params->>'after_action_id'
      WHERE a.id = ${id} FOR UPDATE OF a`;
    return row;
  }

  private async mail(tx: TransactionSql, a: ActionRow): Promise<MailRow | undefined> {
    const id = a.params.mail_id;
    if (typeof id !== 'string' || !UUID.test(id)) return undefined;
    const [row] = await tx<MailRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body, v.attachments, v.trashed,
             v.fields_enc, v.body_enc, v.sensitivity
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${id} AND r.kind = 'mail'`;
    return row;
  }
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function outgoingOf(a: ActionRow, orig?: MailRow): OutgoingMessage {
  const from = String(a.params.from_address);
  const to = stringList(a.params.to);
  const cc = stringList(a.params.cc);
  const text = String(a.params.body);
  const subject = a.action_type === 'mail.forward'
    ? (typeof a.params.subject === 'string' && a.params.subject.trim() !== ''
        ? a.params.subject
        : forwardSubject(typeof orig?.fields.title === 'string' ? orig.fields.title : ''))
    : String(a.params.subject);
  const gmailRef = orig?.fields.gmail as { message_id?: string | null } | undefined;
  const inReplyTo = a.action_type === 'mail.reply'
    ? sanitizeMessageId(gmailRef?.message_id)
    : undefined;
  return {
    messageId: `<${a.id}@nambox.local>`,
    from,
    to,
    ...(cc.length > 0 ? { cc } : {}),
    subject,
    text,
    ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
  };
}

function draftOf(a: ActionRow, orig?: MailRow): DraftMessage {
  const cc = stringList(a.params.cc);
  const gmailRef = orig?.fields.gmail as { message_id?: string | null } | undefined;
  const inReplyTo = sanitizeMessageId(gmailRef?.message_id);
  return {
    messageId: `<draft-${a.id}@nambox.local>`,
    from: String(a.params.from_address),
    to: stringList(a.params.to),
    ...(cc.length > 0 ? { cc } : {}),
    subject: String(a.params.subject),
    text: String(a.params.body),
    ...(inReplyTo ? { inReplyTo } : {}),
  };
}

function changeOf(a: ActionRow): GmailChange {
  switch (a.action_type as ChangeType) {
    case 'mail.archive': return { kind: 'archive' };
    case 'mail.label_add': return { kind: 'label_add', label: String(a.params.label).trim() };
    case 'mail.label_remove': return { kind: 'label_remove', label: String(a.params.label).trim() };
    case 'mail.mark_read': return { kind: 'mark_read' };
    case 'mail.mark_unread': return { kind: 'mark_unread' };
    case 'mail.trash': return { kind: 'trash' };
    case 'mail.delete_forever': return { kind: 'delete_forever' };
    case 'mail.unspam': {
      const to = typeof a.params.target_folder === 'string' && a.params.target_folder.trim()
        ? a.params.target_folder.trim()
        : 'INBOX';
      return { kind: 'unspam', to };
    }
  }
}

/** The record after the change: the same mail, with Gmail's new state. */
function after(a: ActionRow, mail: MailRow): VersionContent {
  const fields = mail.fields;
  const state = {
    ...((fields.gmail_state as unknown as (GmailState & { prior_location?: string }) | undefined) ?? {
      read: false,
      starred: false,
      location: 'in_folder',
    }),
  };
  const held = typeof fields.held === 'string';
  const labels = new Set(state.labels ?? []);
  switch (a.action_type as ChangeType) {
    case 'mail.archive': state.location = 'archived'; break;
    case 'mail.trash': {
      const currentLocation = state.location as string;
      if (currentLocation !== 'trash' && currentLocation !== 'trashed') {
        state.prior_location = currentLocation;
      }
      state.location = 'trash';
      if (a.params.erase_content === true) {
        // V2-18: Content-free tombstone on Ignore & Bin (zero retained body/summary/digest).
        const ref = fields.gmail as { message_key?: string } | undefined;
        return {
          fields: {
            title: 'Ignored & Binned',
            tombstone: true,
            disposition: 'ignored_and_binned',
            retention_mode: 'ephemeral',
            gmail: { message_key: ref?.message_key ?? null },
            gmail_state: state as unknown as Json,
          },
          body: '',
          attachments: [],
          trashed: true,
        };
      }
      break;
    }
    case 'mail.unspam':
      state.location = a.params.target_folder === '[Gmail]/All Mail' ? 'archived' : 'in_folder';
      break;
    case 'mail.mark_read': state.read = true; break;
    case 'mail.mark_unread': state.read = false; break;
    case 'mail.label_add': labels.add(String(a.params.label).trim()); break;
    case 'mail.label_remove': labels.delete(String(a.params.label).trim()); break;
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
