// B2, changes made in Gmail itself (design, "Changes made in Gmail itself"): reads, stars, labels,
// archives and deletions the owner makes in the Gmail app come in as new versions with source
// `import`, no approval needed. Gmail is only read: the folder opens read-only.
//
// A change NamBox made itself (an approved label change, B3 and B6) comes back from Gmail as an echo.
// It is not imported a second time: either the record already shows it, or `ownWrites` says the
// change is NamBox's own and still on its way.
import type { Sql, TransactionSql } from 'postgres';
import type { Json } from '../../db/canonical.js';
import { changeRecord, RecordConflict, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import { classifyFolderKind, type GmailCategory, type GmailFolderKind, type MailClient, type ObservedMail } from '../in/client.js';
import { backfillMissingRecipients, stateOf, type BackfillRecipientsReport, type GmailState, type MailLocation } from '../in/import.js';

export { backfillMissingRecipients, type BackfillRecipientsReport };

/** NamBox's own Gmail writes still on their way back (B6 supplies the real one). */
export interface OwnWrites {
  isOwnEcho(messageKey: string, state: GmailState): boolean | Promise<boolean>;
}

export const NO_OWN_WRITES: OwnWrites = { isOwnEcho: () => false };

export interface SyncReport {
  /** Records that got a new version. */
  changed: number;
  /** Changes recognised as NamBox's own, not imported again. */
  echoes: number;
  /** Records that moved on while this ran; looked at again next time. */
  conflicts: number;
}

export interface GmailSyncOptions {
  sql: Sql;
  tenantId: string;
  client: MailClient;
  folder?: string;
  ownWrites?: OwnWrites;
  /** Workspace tag names that sync both ways with Gmail labels (B6). */
  workspaceTags?: readonly string[];
}

interface Known {
  record_id: string;
  version_id: string;
  fields: { [key: string]: Json };
  body: string;
  attachments: VersionContent['attachments'];
  trashed: boolean;
}

interface GmailRef {
  message_key: string;
  gmail_id: string | null;
  folder: string;
  folder_kind?: GmailFolderKind;
  uid: number;
  uid_validity: string;
  category?: GmailCategory;
}

const IMPORTER = { id: null, kind: 'system' } as const;

export class GmailSync {
  private readonly folder: string;
  private readonly ownWrites: OwnWrites;
  private readonly workspaceTags: Map<string, string>;

  constructor(private readonly o: GmailSyncOptions) {
    this.folder = o.folder ?? 'INBOX';
    this.ownWrites = o.ownWrites ?? NO_OWN_WRITES;
    this.workspaceTags = new Map((o.workspaceTags ?? []).map((t) => [t.toLowerCase(), t]));
  }

  async run(): Promise<SyncReport> {
    const report: SyncReport = { changed: 0, echoes: 0, conflicts: 0 };
    const box = await this.o.client.openReadOnly(this.folder);
    let seen: ObservedMail[];
    let uidValidity: string;
    try {
      seen = await box.observe();
      uidValidity = box.state.uidValidity;
    } finally {
      await box.close();
    }
    const byGmailId = new Map(seen.filter((m) => m.gmailId).map((m) => [m.gmailId!, m]));
    const byUid = new Map(seen.map((m) => [m.uid, m]));

    for (const rec of await this.known()) {
      const ref = rec.fields.gmail as unknown as GmailRef;
      const before = rec.fields.gmail_state as unknown as GmailState | undefined;
      const held = typeof rec.fields.held === 'string';
      const now = (ref.gmail_id && byGmailId.get(ref.gmail_id))
        || (ref.uid_validity === uidValidity ? byUid.get(ref.uid) : undefined);

      let state: GmailState;
      let nextRef = ref;
      if (now) {
        state = stateOf(now, 'in_folder', held);
        const categoryChanged = !held && Boolean(now.category) && ref.category !== now.category;
        const expectedFolderKind = classifyFolderKind(this.folder);
        const folderKindRestored = !held
          && (ref.folder_kind === 'bin' || ref.folder_kind === 'spam')
          && expectedFolderKind !== ref.folder_kind;
        if (
          now.uid !== ref.uid
          || ref.uid_validity !== uidValidity
          || (now.gmailId && ref.gmail_id !== now.gmailId)
          || categoryChanged
          || folderKindRestored
        ) {
          nextRef = {
            ...ref,
            gmail_id: now.gmailId ?? ref.gmail_id,
            uid: now.uid,
            uid_validity: uidValidity,
            ...(categoryChanged && now.category ? { category: now.category } : {}),
            ...(folderKindRestored ? { folder_kind: expectedFolderKind } : {}),
          };
        }
      } else {
        // Without a gmail_id we cannot tell a UIDVALIDITY renumber from a deletion; avoid falsely marking gone.
        if (!ref.gmail_id && ref.uid_validity !== uidValidity) continue;
        // Gone from the folder. Keep tracking archived/trashed mail until permanently gone.
        if (before && before.location === 'gone') continue;
        const location: MailLocation = ref.gmail_id ? await this.o.client.locate(ref.gmail_id) : 'gone';
        state = { ...(before ?? { read: false, starred: false }), location };
        if (held) delete state.labels;
        if (!held && location === 'trash' && ref.folder_kind !== 'bin') {
          nextRef = { ...ref, folder_kind: 'bin' };
        } else if (!held && location === 'archived' && (ref.folder_kind === 'bin' || ref.folder_kind === 'spam')) {
          nextRef = { ...ref, folder_kind: 'all_mail' };
        }
      }

      if (before && sameState(before, state) && nextRef === ref) continue;
      if (before && !sameState(before, state) && await this.ownWrites.isOwnEcho(ref.message_key, state)) {
        report.echoes += 1;
        if (nextRef !== ref) {
          try {
            await withTenant(this.o.sql, this.o.tenantId, (tx) => this.write(tx, rec, nextRef, before, before, held));
          } catch (error) {
            if (error instanceof RecordConflict) report.conflicts += 1;
            else throw error;
          }
        }
        continue;
      }
      try {
        await withTenant(this.o.sql, this.o.tenantId, (tx) => this.write(tx, rec, nextRef, before, state, held));
        report.changed += 1;
      } catch (error) {
        if (error instanceof RecordConflict) report.conflicts += 1;
        else throw error;
      }
    }
    return report;
  }

  /** Mail imported from this folder that NamBox still thinks is somewhere in Gmail. */
  private async known(): Promise<Known[]> {
    return withTenant(this.o.sql, this.o.tenantId, (tx) => tx<Known[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields, v.body, v.attachments, v.trashed
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail' AND v.fields->'gmail'->>'folder' = ${this.folder}
        AND coalesce(v.fields->'gmail_state'->>'location', 'in_folder') <> 'gone'
      ORDER BY r.id`);
  }

  private async write(
    tx: TransactionSql,
    rec: Known,
    ref: GmailRef,
    before: GmailState | undefined,
    state: GmailState,
    held: boolean,
  ): Promise<void> {
    const nextFields: { [key: string]: Json } = {
      ...rec.fields,
      gmail: ref as unknown as Json,
      gmail_state: state as unknown as Json,
    };
    if (!held && this.workspaceTags.size > 0 && Array.isArray(state.labels)) {
      nextFields.workspace_tags = syncWorkspaceTags(
        rec.fields.workspace_tags,
        before?.labels ?? [],
        state.labels,
        this.workspaceTags,
      );
    }
    await changeRecord(tx, this.o.tenantId, {
      recordId: rec.record_id,
      baseVersionId: rec.version_id,
      content: {
        fields: nextFields,
        body: rec.body,
        attachments: rec.attachments,
        // Decision 244: a delete in Gmail is only noted (gmail_state.location); preserve existing trashed flag.
        trashed: rec.trashed,
      },
      actor: IMPORTER,
      source: 'import',
      action: 'mail.sync',
    });
  }
}

function syncWorkspaceTags(
  currentField: Json | undefined,
  prevLabels: readonly string[],
  nextLabels: readonly string[],
  knownWorkspaceTags: ReadonlyMap<string, string>,
): string[] {
  const tags = new Set<string>(Array.isArray(currentField) ? currentField.filter((x): x is string => typeof x === 'string') : []);
  const prevSet = new Set(prevLabels.map((l) => l.toLowerCase()));
  const nextSet = new Set(nextLabels.map((l) => l.toLowerCase()));
  for (const [lower, canonical] of knownWorkspaceTags.entries()) {
    if (nextSet.has(lower) && !prevSet.has(lower)) tags.add(canonical);
    else if (!nextSet.has(lower) && prevSet.has(lower)) tags.delete(canonical);
  }
  return [...tags].sort();
}
function sameState(a: GmailState, b: GmailState): boolean {
  return a.read === b.read && a.starred === b.starred && a.location === b.location
    && JSON.stringify(a.labels ?? null) === JSON.stringify(b.labels ?? null);
}
