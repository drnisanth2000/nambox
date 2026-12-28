// B1, mail import (design §3): the unread mail first, then everything new. Reading never changes
// Gmail (folders open read-only). Each mail becomes a record with versions, written with source
// `import` (decision 239); a mail already in NamBox is recognised by its Message-ID, so a second run,
// a move to another folder or a Gmail renumbering (UIDVALIDITY) makes no duplicate.
//
// Patient mail is stored only as encrypted `phi` (design, "Patient mail storage"), and that storage
// does not exist yet (C4). Until it does, a mail the gate does not call ordinary — patient, unsure,
// or a gate that failed — is held: its record keeps only where it sits in Gmail, never its sender,
// subject or text (decision 243).
import type { Sql, TransactionSql } from 'postgres';
import type { Json } from '../../db/canonical.js';
import { changeRecord, createRecord, type Attachment, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import { classifyFolderKind, type FolderState, type GmailCategory, type GmailFolderKind, type MailClient, type ObservedMail } from './client.js';
import { parseMail, resolveGmailCategory, type ParsedMail } from './parse.js';

export type GateVerdict = 'ordinary' | 'patient' | 'unsure';
/** C1's gate. Anything but 'ordinary', or an error, holds the mail. */
export type Gate = (mail: ParsedMail) => GateVerdict | Promise<GateVerdict>;

export interface ImportReport {
  imported: number;
  /** Already in NamBox: same Message-ID. */
  alreadyHad: number;
  /** Recorded without content until encrypted storage exists. */
  held: number;
  /** Could not be read or saved; tried again next run. */
  failed: number;
}

export interface MailImporterOptions {
  sql: Sql;
  tenantId: string;
  client: MailClient;
  gate: Gate;
  folder?: string;
  /** Mails fetched per round trip. */
  batchSize?: number;
  now?: () => Date;
  /** Optional callback invoked after a new ordinary (non-held) mail record commits. */
  onImportedRecord?: (recordId: string) => void;
}

const DAY = 24 * 60 * 60 * 1000;
const IMPORTER = { id: null, kind: 'system' } as const;

interface Location {
  folder: string;
  uid: number;
  uid_validity: string;
}

/** Where a mail is, as NamBox last saw it in Gmail (B2 keeps this up to date). */
export type MailLocation = 'in_folder' | 'archived' | 'trash' | 'gone';

export interface GmailState {
  read: boolean;
  starred: boolean;
  /** Left out for held mail: a label may carry a patient's name. */
  labels?: string[];
  location: MailLocation;
}

/** The state to store: held mail keeps no labels. */
export function stateOf(seen: Omit<ObservedMail, 'uid' | 'gmailId'>, location: MailLocation, held: boolean): GmailState {
  return held
    ? { read: seen.read, starred: seen.starred, location }
    : { read: seen.read, starred: seen.starred, labels: [...seen.labels].sort(), location };
}

interface ExistingMail {
  recordId: string;
  versionId: string;
  fields: Record<string, Json>;
  body: string;
  attachments: Attachment[];
  trashed: boolean;
  isEncryptedPhi: boolean;
}

export class MailImporter {
  private readonly folder: string;
  private readonly batchSize: number;
  private readonly now: () => Date;

  constructor(private readonly o: MailImporterOptions) {
    this.folder = o.folder ?? 'INBOX';
    const batchSize = o.batchSize ?? 50;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError('batchSize must be a positive integer');
    }
    this.batchSize = batchSize;
    this.now = o.now ?? (() => new Date());
  }

  /** Step one: every mail still unread in Gmail. Does not advance the new-mail checkpoint. */
  async importUnread(signal?: AbortSignal): Promise<ImportReport> {
    return this.run((folder) => folder.unreadUids(), undefined, signal);
  }

  /** Step two, and every run after: mail that arrived since the last completed scan. */
  async importNew(signal?: AbortSignal): Promise<ImportReport> {
    let previousCheckpoint: number | null = null;
    let folderState: FolderState | null = null;
    let safeCheckpoint: number | null = null;
    let sawFailure = false;

    const report = await this.run(
      async (folder) => {
        folderState = folder.state;
        previousCheckpoint = await this.checkpointUid(folder.state);
        safeCheckpoint = previousCheckpoint;
        if (previousCheckpoint !== null) return folder.uidsFrom(previousCheckpoint + 1);
        // Renumbered by Gmail, or nothing scanned here yet: look back from the last import, by day.
        // The Message-ID check drops what is already in NamBox.
        const last = await this.lastImportAt();
        const since = new Date((last ?? this.now()).getTime() - DAY);
        return folder.uidsSince(since);
      },
      (uid, ok) => {
        if (sawFailure) return;
        if (ok) safeCheckpoint = uid;
        else sawFailure = true;
      },
      signal,
    );

    if (!signal?.aborted && folderState && safeCheckpoint !== null && safeCheckpoint !== previousCheckpoint) {
      await this.saveCheckpoint(folderState, safeCheckpoint);
    }
    return report;
  }

  private async run(
    pick: (folder: Awaited<ReturnType<MailClient['openReadOnly']>>) => Promise<number[]>,
    onUid?: (uid: number, ok: boolean) => void,
    signal?: AbortSignal,
  ) {
    const report: ImportReport = { imported: 0, alreadyHad: 0, held: 0, failed: 0 };
    if (signal?.aborted) return report;
    const folder = await this.o.client.openReadOnly(this.folder);
    try {
      const uids = await pick(folder);
      for (let i = 0; i < uids.length; i += this.batchSize) {
        if (signal?.aborted) break;
        const batch = uids.slice(i, i + this.batchSize);
        const fetchedUids = new Set<number>();
        for await (const fetched of folder.fetch(batch)) {
          if (signal?.aborted) break;
          fetchedUids.add(fetched.uid);
          const at: Location = { folder: this.folder, uid: fetched.uid, uid_validity: folder.state.uidValidity };
          try {
            report[await this.importOne(fetched, at)] += 1;
            onUid?.(fetched.uid, true);
          } catch {
            report.failed += 1; // no detail: an error here may quote the mail
            onUid?.(fetched.uid, false);
          }
        }
        if (signal?.aborted) break;
        for (const uid of batch) {
          if (!fetchedUids.has(uid)) {
            report.failed += 1; // gone from Gmail between search and fetch
            onUid?.(uid, false);
          }
        }
      }
    } finally {
      await folder.close();
    }
    return report;
  }

  private async importOne(fetched: FetchedMailLike, at: Location): Promise<'imported' | 'alreadyHad' | 'held'> {
    const mail = await parseMail(fetched.source);
    let verdict: GateVerdict;
    try {
      verdict = await this.o.gate(mail);
    } catch {
      verdict = 'unsure';
    }
    const held = verdict !== 'ordinary';
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      // Two imports of one mail at once would both see it missing; one waits for the other.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.o.tenantId + mail.messageKey}, 0))`;
      const existing = await this.findExisting(tx, mail.messageKey);
      if (existing) {
        const prev = existing.fields.gmail as {
          folder?: string;
          uid?: number;
          uid_validity?: string;
          gmail_id?: string | null;
          thread_id?: string | null;
          category?: GmailCategory;
          folder_kind?: GmailFolderKind;
        } | undefined;
        const folderKind = classifyFolderKind(at.folder);
        const category = resolveGmailCategory(fetched.category, mail);
        const incomingThreadId = typeof fetched.threadId === 'string' && fetched.threadId.trim()
          ? fetched.threadId.trim()
          : (prev?.thread_id ?? null);
        // Only relocate/backfill when the same Gmail message moved or is re-fetched (matching gmail_id) and is ordinary;
        // a different Gmail message reusing a Message-ID must never overwrite the stored location.
        const sameGmailMessage = Boolean(
          prev?.gmail_id && fetched.gmailId && prev.gmail_id === fetched.gmailId,
        );
        const storedHeld = typeof existing.fields.held === 'string';
        const locationChanged = Boolean(
          prev
          && (
            prev.folder !== at.folder
            || prev.uid !== at.uid
            || prev.uid_validity !== at.uid_validity
            || prev.folder_kind !== folderKind
            || (fetched.category && prev.category !== category)
          ),
        );
        const backfillPatch: Record<string, Json> = {};
        if (incomingThreadId && !existing.fields.thread_id) backfillPatch.thread_id = incomingThreadId;
        if (mail.authSpf && !existing.fields.auth_spf) backfillPatch.auth_spf = mail.authSpf;
        if (mail.authDkim && !existing.fields.auth_dkim) backfillPatch.auth_dkim = mail.authDkim;
        if (mail.authDmarc && !existing.fields.auth_dmarc) backfillPatch.auth_dmarc = mail.authDmarc;
        if (mail.listUnsubscribeUrl && !existing.fields.list_unsubscribe_url) {
          backfillPatch.list_unsubscribe_url = mail.listUnsubscribeUrl;
        }
        if (mail.listUnsubscribeMailto && !existing.fields.list_unsubscribe_mailto) {
          backfillPatch.list_unsubscribe_mailto = mail.listUnsubscribeMailto;
        }
        if (mail.listUnsubscribeOneClick && existing.fields.list_unsubscribe_one_click !== true) {
          backfillPatch.list_unsubscribe_one_click = true;
        }
        if (mail.listId && !existing.fields.list_id) backfillPatch.list_id = mail.listId;
        const threadMissingInGmailRef = Boolean(incomingThreadId && !prev?.thread_id);
        const hasBackfill = Object.keys(backfillPatch).length > 0 || threadMissingInGmailRef;

        if (
          !held
          && !storedHeld
          && !existing.isEncryptedPhi
          && sameGmailMessage
          && (locationChanged || hasBackfill)
        ) {
          await changeRecord(tx, this.o.tenantId, {
            recordId: existing.recordId,
            baseVersionId: existing.versionId,
            content: {
              fields: {
                ...existing.fields,
                ...backfillPatch,
                gmail: gmail(mail, at, fetched.gmailId, {
                  folderKind,
                  category: fetched.category ? category : (prev?.category ?? category),
                  threadId: incomingThreadId,
                }),
              },
              body: existing.body,
              attachments: existing.attachments,
              trashed: existing.trashed,
            },
            actor: IMPORTER,
            source: 'import',
            action: locationChanged ? 'mail.relocate' : 'mail.backfill_metadata',
          });
        }
        return { kind: 'alreadyHad' as const, recordId: null };
      }
      const created = await createRecord(tx, this.o.tenantId, {
        kind: 'mail',
        content: held ? heldContent(mail, at, fetched, verdict) : mailContent(mail, at, fetched),
        actor: IMPORTER,
        source: 'import',
        action: 'mail.import',
      });
      // R3-15: Auto-unsnooze any snoozed mail in the same Gmail thread when a new reply arrives.
      const incomingThreadId = typeof fetched.threadId === 'string' && fetched.threadId.trim()
        ? fetched.threadId.trim()
        : null;
      if (incomingThreadId) {
        await this.autoUnsnoozeThread(tx, incomingThreadId, created.recordId);
      }
      return held
        ? { kind: 'held' as const, recordId: null }
        : { kind: 'imported' as const, recordId: created.recordId };
    });
    if (outcome.kind === 'imported' && outcome.recordId) {
      try {
        this.o.onImportedRecord?.(outcome.recordId);
      } catch {
        // Never fail an already-committed import if an observer callback throws.
      }
    }
    return outcome.kind;
  }

  private async findExisting(tx: TransactionSql, messageKey: string): Promise<ExistingMail | null> {
    const [row] = await tx<{
      record_id: string;
      version_id: string;
      fields: Record<string, Json>;
      body: string;
      attachments: Attachment[];
      trashed: boolean;
      sensitivity: string;
      has_fields_enc: boolean;
      has_body_enc: boolean;
    }[]>`
      SELECT
        r.id AS record_id,
        v.id AS version_id,
        v.fields,
        v.body,
        v.attachments,
        v.trashed,
        v.sensitivity,
        (v.fields_enc IS NOT NULL) AS has_fields_enc,
        (v.body_enc IS NOT NULL) AS has_body_enc
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail' AND v.fields->'gmail'->>'message_key' = ${messageKey}
      LIMIT 1`;
    if (!row) return null;
    return {
      recordId: row.record_id,
      versionId: row.version_id,
      fields: row.fields,
      body: row.body,
      attachments: row.attachments,
      trashed: row.trashed,
      isEncryptedPhi: row.sensitivity === 'phi'
        || row.sensitivity === 'vault'
        || row.has_fields_enc
        || row.has_body_enc
        || row.fields.sensitivity === 'phi',
    };
  }

  private async checkpointUid(state: FolderState): Promise<number | null> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<{ last_uid: number | null }[]>`
        SELECT (v.fields->>'last_uid')::bigint::int AS last_uid
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail_sync' AND v.fields->>'folder' = ${this.folder}
          AND v.fields->>'uid_validity' = ${state.uidValidity}
        LIMIT 1`;
      return row?.last_uid ?? null;
    });
  }

  private async saveCheckpoint(state: FolderState, lastUid: number): Promise<void> {
    await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}sync:${this.folder}`}, 0))`;
      const [existing] = await tx<{ record_id: string; version_id: string }[]>`
        SELECT r.id AS record_id, v.id AS version_id
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail_sync' AND v.fields->>'folder' = ${this.folder}
        LIMIT 1`;
      const content: VersionContent = {
        fields: { folder: this.folder, uid_validity: state.uidValidity, last_uid: lastUid },
        body: '',
        attachments: [],
        trashed: false,
      };
      if (existing) {
        await changeRecord(tx, this.o.tenantId, {
          recordId: existing.record_id,
          baseVersionId: existing.version_id,
          content,
          actor: IMPORTER,
          source: 'system',
          action: 'mail.sync',
        });
      } else {
        await createRecord(tx, this.o.tenantId, {
          kind: 'mail_sync',
          content,
          actor: IMPORTER,
          source: 'system',
          action: 'mail.sync',
        });
      }
    });
  }

  private async lastImportAt(): Promise<Date | null> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<{ last: Date | null }[]>`
        SELECT max(r.created_at) AS last
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail' AND v.fields->'gmail'->>'folder' = ${this.folder}`;
      return row?.last ?? null;
    });
  }
  private async autoUnsnoozeThread(tx: TransactionSql, threadId: string, incomingRecordId: string): Promise<void> {
    const snoozedRows = await tx<{
      record_id: string;
      version_id: string;
      fields: Record<string, Json>;
      body: string;
      attachments: Attachment[];
      trashed: boolean;
    }[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields, v.body, v.attachments, v.trashed
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.kind = 'mail'
         AND r.id <> ${incomingRecordId}::uuid
         AND r.deleted_at IS NULL
         AND NOT v.trashed
         AND v.fields_enc IS NULL
         AND v.body_enc IS NULL
         AND coalesce(v.fields->>'inbox_state', 'triage') = 'snoozed'
         AND (v.fields->>'thread_id' = ${threadId} OR v.fields->'gmail'->>'thread_id' = ${threadId})`;
    for (const row of snoozedRows) {
      const nextFields: Record<string, Json> = { ...row.fields, inbox_state: 'triage' };
      delete nextFields.snoozed_until;
      delete nextFields.snooze_note;
      await changeRecord(tx, this.o.tenantId, {
        recordId: row.record_id,
        baseVersionId: row.version_id,
        content: {
          fields: nextFields,
          body: row.body,
          attachments: row.attachments,
          trashed: row.trashed,
        },
        actor: IMPORTER,
        source: 'import',
        action: 'mail.auto_unsnooze',
      });
    }
  }
}

type FetchedMailLike = Omit<ObservedMail, 'uid'> & { source: Buffer };

function gmail(
  mail: ParsedMail,
  at: Location,
  gmailId: string | null,
  meta: { folderKind: GmailFolderKind; category?: GmailCategory; threadId?: string | null },
): Json {
  const threadId = typeof meta.threadId === 'string' && meta.threadId.trim() ? meta.threadId.trim() : null;
  return {
    message_key: mail.messageKey,
    message_id: mail.messageId,
    gmail_id: gmailId,
    ...(threadId ? { thread_id: threadId } : {}),
    folder: at.folder,
    folder_kind: meta.folderKind,
    uid: at.uid,
    uid_validity: at.uid_validity,
    ...(meta.category ? { category: meta.category } : {}),
  };
}

function mailContent(mail: ParsedMail, at: Location, seen: FetchedMailLike): VersionContent {
  const folderKind = classifyFolderKind(at.folder);
  const category = resolveGmailCategory(seen.category, mail);
  const threadId = typeof seen.threadId === 'string' && seen.threadId.trim() ? seen.threadId.trim() : null;
  return {
    fields: {
      title: mail.subject || '(no subject)',
      sender: mail.from,
      ...(mail.fromName ? { sender_name: mail.fromName } : {}),
      to: mail.to,
      sent_at: mail.sentAt,
      attachments: mail.attachments.map((a) => ({ name: a.name, size: a.size, type: a.type })),
      workspace_tags: [],
      ...(mail.authSpf ? { auth_spf: mail.authSpf } : {}),
      ...(mail.authDkim ? { auth_dkim: mail.authDkim } : {}),
      ...(mail.authDmarc ? { auth_dmarc: mail.authDmarc } : {}),
      ...(mail.listUnsubscribeUrl ? { list_unsubscribe_url: mail.listUnsubscribeUrl } : {}),
      ...(mail.listUnsubscribeMailto ? { list_unsubscribe_mailto: mail.listUnsubscribeMailto } : {}),
      ...(mail.listUnsubscribeOneClick ? { list_unsubscribe_one_click: true } : {}),
      ...(mail.listId ? { list_id: mail.listId } : {}),
      ...(threadId ? { thread_id: threadId } : {}),
      gmail: gmail(mail, at, seen.gmailId, { folderKind, category, threadId }),
      gmail_state: stateOf(seen, 'in_folder', false) as unknown as Json,
    },
    body: mail.text,
    // Stored files only; an attachment is a name in `fields` until it is filed.
    attachments: [],
    trashed: false,
  };
}

function heldContent(mail: ParsedMail, at: Location, seen: FetchedMailLike, verdict: GateVerdict): VersionContent {
  const folderKind = classifyFolderKind(at.folder);
  const threadId = typeof seen.threadId === 'string' && seen.threadId.trim() ? seen.threadId.trim() : null;
  return {
    fields: {
      title: 'Held: possible patient mail',
      held: verdict === 'patient' ? 'patient' : 'unsure',
      gmail: gmail(mail, at, seen.gmailId, { folderKind, threadId }),
      gmail_state: stateOf(seen, 'in_folder', true) as unknown as Json,
    },
    body: '',
    attachments: [],
    trashed: false,
  };
}

export interface BackfillRecipientsReport {
  scanned: number;
  updated: number;
  skipped: number;
  failed: number;
  nextCursor?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Idempotent read-only backfill for existing ordinary mail records with missing/empty `fields.to`.
 * Opens Gmail strictly read-only, verifies `messageKey` before writing, and records each update
 * through canonical `changeRecord` with audit action `mail.backfill_recipients`.
 * Supports keyset pagination via `afterId` / `nextCursor` to avoid head-of-line starvation.
 */
export async function backfillMissingRecipients(opts: {
  sql: Sql;
  tenantId: string;
  client: MailClient;
  folder?: string;
  limit?: number;
  afterId?: string | null;
}): Promise<BackfillRecipientsReport> {
  const report: BackfillRecipientsReport = { scanned: 0, updated: 0, skipped: 0, failed: 0, nextCursor: null };
  const limit = opts.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('limit must be a positive integer');
  }
  const afterId = opts.afterId?.trim() || null;
  if (afterId !== null && !UUID_RE.test(afterId)) {
    throw new RangeError('afterId must be a valid UUID');
  }

  interface CandidateRow {
    record_id: string;
    version_id: string;
    fields: Record<string, Json>;
    body: string;
    attachments: Attachment[];
    trashed: boolean;
  }

  const candidates = await withTenant(opts.sql, opts.tenantId, (tx) => tx<CandidateRow[]>`
    SELECT r.id AS record_id, v.id AS version_id, v.fields, v.body, v.attachments, v.trashed
    FROM records r
    JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.kind = 'mail'
      AND v.trashed = false
      AND v.fields->>'held' IS NULL
      AND (
        v.fields->'to' IS NULL
        OR jsonb_typeof(v.fields->'to') <> 'array'
        OR jsonb_array_length(v.fields->'to') = 0
      )
      AND v.fields->'gmail'->>'folder' IS NOT NULL
      AND v.fields->'gmail'->>'uid' IS NOT NULL
      AND v.fields->'gmail'->>'uid_validity' IS NOT NULL
      ${opts.folder ? tx`AND v.fields->'gmail'->>'folder' = ${opts.folder}` : tx``}
      ${afterId ? tx`AND r.id > ${afterId}::uuid` : tx``}
    ORDER BY r.id
    LIMIT ${limit}`);

  if (candidates.length === 0) return report;
  if (candidates.length === limit) {
    report.nextCursor = candidates[candidates.length - 1]!.record_id;
  }

  const byFolder = new Map<string, CandidateRow[]>();
  for (const row of candidates) {
    const folder = (row.fields.gmail as { folder?: string } | undefined)?.folder;
    if (!folder) {
      report.skipped += 1;
      continue;
    }
    const list = byFolder.get(folder) ?? [];
    list.push(row);
    byFolder.set(folder, list);
  }

  for (const [folderName, rows] of byFolder.entries()) {
    let folder;
    try {
      folder = await opts.client.openReadOnly(folderName);
    } catch {
      report.failed += rows.length;
      continue;
    }
    try {
      const uidMap = new Map<number, CandidateRow[]>();
      for (const row of rows) {
        report.scanned += 1;
        const ref = row.fields.gmail as { uid?: number; uid_validity?: string; message_key?: string } | undefined;
        if (
          !ref
          || typeof ref.uid !== 'number'
          || !Number.isInteger(ref.uid)
          || ref.uid < 1
          || ref.uid_validity !== folder.state.uidValidity
        ) {
          report.skipped += 1;
          continue;
        }
        const bucket = uidMap.get(ref.uid) ?? [];
        bucket.push(row);
        uidMap.set(ref.uid, bucket);
      }

      const uids = [...uidMap.keys()].sort((a, b) => a - b);
      if (uids.length === 0) continue;

      const seenUids = new Set<number>();
      for await (const fetched of folder.fetch(uids)) {
        seenUids.add(fetched.uid);
        const matches = uidMap.get(fetched.uid) ?? [];
        let parsed: ParsedMail;
        try {
          parsed = await parseMail(fetched.source);
        } catch {
          report.failed += matches.length;
          continue;
        }
        for (const row of matches) {
          const ref = row.fields.gmail as { message_key?: string } | undefined;
          const recipients = parsed.to.length > 0 ? parsed.to : (parsed.deliveredTo ?? []);
          if (!ref?.message_key || parsed.messageKey !== ref.message_key || recipients.length === 0) {
            report.skipped += 1;
            continue;
          }
          try {
            await withTenant(opts.sql, opts.tenantId, (tx) =>
              changeRecord(tx, opts.tenantId, {
                recordId: row.record_id,
                baseVersionId: row.version_id,
                content: {
                  fields: { ...row.fields, to: recipients },
                  body: row.body,
                  attachments: row.attachments,
                  trashed: row.trashed,
                },
                actor: IMPORTER,
                source: 'import',
                action: 'mail.backfill_recipients',
              }),
            );
            report.updated += 1;
          } catch {
            report.failed += 1;
          }
        }
      }
      for (const uid of uids) {
        if (!seenUids.has(uid)) {
          report.skipped += (uidMap.get(uid) ?? []).length;
        }
      }
    } finally {
      await folder.close();
    }
  }

  return report;
}
