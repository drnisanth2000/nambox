// E2: the Inbox. One store ("All workspaces"); each workspace is a view by tag, so a mail with
// two tags shows in both (design §2). Suggestions show where they came from.
import { useState } from 'react'
import type { FacetOption, MailSyncResult, NamBoxApi, Proposal, RecordView } from '../../api/contract'
import {
  isGmailTabKey,
  isReadOnlyMailTab,
  labelsOfMailRecord,
  tabOfMailRecord,
  type GmailTabKey,
} from '../../api/mailV2'
import { useApi } from '../../app/ApiContext'
import { Link, useLocationSearch } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { proposalSource } from './describe'
import { StudyPanel } from './StudyPanel'
import css from './Inbox.module.css'

/** Every page of mail, until the cursor runs out. A cursor seen twice stops the loop rather than spin. */
export async function loadMail(api: NamBoxApi): Promise<RecordView[]> {
  const rows: RecordView[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const result = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor })
    rows.push(...result.rows)
    cursor = result.next_cursor
    if (cursor !== null && seen.has(cursor)) throw new Error('The mail list repeated a page')
    if (cursor !== null) seen.add(cursor)
  } while (cursor)
  return rows
}

export const tagsOf = (m: RecordView): string[] =>
  Array.isArray(m.current.fields.workspace_tags) ? (m.current.fields.workspace_tags as string[]) : []
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function formatSyncSummary(res: MailSyncResult): string {
  const parts: string[] = []
  if (res.imported > 0) parts.push(`${res.imported} new`)
  if (res.changed > 0) parts.push(`${res.changed} updated`)
  if (res.held > 0) parts.push(`${res.held} held for review`)
  if (res.failed > 0) parts.push(`${res.failed} failed`)
  if ((res.conflicts ?? 0) > 0) parts.push(`${res.conflicts} deferred`)
  if ((res.triage_failed ?? 0) > 0) parts.push(`${res.triage_failed} triage incomplete`)
  if (parts.length === 0) return 'Inbox is up to date.'
  return `Synced: ${parts.join(', ')}.`
}

export interface InboxProps {
  activeTab?: GmailTabKey
  activeLabel?: string | null
}

export function Inbox({ activeTab: propTab, activeLabel: propLabel }: InboxProps = {}) {
  const api = useApi()
  const search = useLocationSearch()
  const params = new URLSearchParams(search)
  const rawTab = params.get('tab')
  const activeTab: GmailTabKey = propTab ?? (isGmailTabKey(rawTab) ? rawTab : 'primary')
  const activeLabel = propLabel !== undefined ? propLabel : (params.get('label') || null)
  const readOnlyTab = isReadOnlyMailTab(activeTab)

  const registry = useApiData((a) => a.getRegistry(), [])
  const mail = useApiData(loadMail, [])
  const proposals = useApiData((a) => a.listProposals(), [])
  const [view, setView] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)

  const tagOptions: FacetOption[] = [...(registry.data?.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])]
    .sort((a, b) => a.position - b.position)
  const labelOf = (key: string) => tagOptions.find((o) => o.key === key)?.label ?? key
  const all = (mail.data ?? []).filter((m) => !m.current.trashed)
  const byTabAndLabel = all.filter((m) => {
    if (tabOfMailRecord(m) !== activeTab) return false
    if (activeLabel) {
      const needle = activeLabel.toLowerCase()
      const matchesLabel = labelsOfMailRecord(m).some((l) => l.toLowerCase() === needle)
        || tagsOf(m).some((t) => t.toLowerCase() === needle)
      if (!matchesLabel) return false
    }
    return true
  })
  const shown = view === null ? byTabAndLabel : byTabAndLabel.filter((m) => tagsOf(m).includes(view))
  const current = shown.find((m) => m.id === selected) ?? null

  async function handleRefresh() {
    if (syncing) return
    setSyncing(true)
    setSyncError(null)
    setSyncNotice(null)
    try {
      const result = await api.syncMail()
      setSyncNotice(formatSyncSummary(result))
    } catch (err) {
      setSyncError(err instanceof Error && err.message ? err.message : 'Could not refresh mail right now.')
    } finally {
      mail.reload()
      proposals.reload()
      setSyncing(false)
    }
  }

  return (
    <div role="tabpanel" id="nambox-inbox-tabpanel" aria-labelledby={`nambox-mail-tab-${activeTab}`}>
      <ScreenHeader
        eyebrow="INBOX"
        title="Inbox"
        right={(
          <button
            type="button"
            className={css.button}
            disabled={syncing}
            onClick={() => void handleRefresh()}
          >
            {syncing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      />
      {syncNotice ? <p role="status" className={css.note}>{syncNotice}</p> : null}
      {syncError ? <p role="alert" className={css.error}>{syncError}</p> : null}
      <div className={css.views} role="group" aria-label="Views">
        <button type="button" className={css.view} aria-pressed={view === null} onClick={() => setView(null)}>
          All workspaces
        </button>
        {tagOptions.map((o) => (
          <button key={`workspace-${o.key}`} type="button" className={css.view} aria-pressed={view === o.key}
            onClick={() => setView(o.key)}>
            {o.label}
          </button>
        ))}
      </div>

      {mail.status === 'error' ? <p role="alert" className={css.error}>The mail could not load.</p> : null}
      {mail.status === 'ready' && shown.length === 0 ? (
        <p className={css.note}>
          {view !== null
            ? `No mail in ${labelOf(view)}.`
            : activeLabel
              ? `No mail labeled ${activeLabel}.`
              : activeTab !== 'primary'
                ? `No mail in ${activeTab}.`
                : 'No mail yet.'}
        </p>
      ) : null}

      <div className={css.layout}>
        <ul className={css.list} aria-label="Mail">
          {shown.map((m) => (
            <li key={m.id}>
              <button type="button" className={css.row} aria-current={m.id === current?.id}
                onClick={() => setSelected(m.id)}>
                <div className={css.title}>{text(m.current.fields.title) || '(no subject)'}</div>
                <div className={css.meta}>{text(m.current.fields.sender)}</div>
                {tagsOf(m).map((t) => <span key={t} className={css.tag}>{labelOf(t)}</span>)}
              </button>
            </li>
          ))}
        </ul>

        {current ? (
          <MailPanel
            mail={current}
            labelOf={labelOf}
            tagOptions={tagOptions}
            readOnlyTab={readOnlyTab}
            activeTab={activeTab}
            suggestions={(proposals.data ?? []).filter((p) => p.items.some((i) => i.record_id === current.id))}
          />
        ) : shown.length ? (
          <p className={css.note}>Pick a mail to see its suggestions.</p>
        ) : null}
      </div>
    </div>
  )
}

function MailPanel({ mail, labelOf, tagOptions, readOnlyTab, activeTab, suggestions }: {
  mail: RecordView
  labelOf: (k: string) => string
  tagOptions: FacetOption[]
  readOnlyTab: boolean
  activeTab: GmailTabKey
  suggestions: Proposal[]
}) {
  const tags = tagsOf(mail)
  const restoreLabel = activeTab === 'bin' ? 'Restore to Inbox' : 'Not Spam'
  return (
    <section className={css.panel} aria-label="Selected mail">
      <h2 style={{ margin: 0, fontSize: 18 }}>{text(mail.current.fields.title) || '(no subject)'}</h2>
      <div className={css.meta}>{text(mail.current.fields.sender)}</div>
      <div className={css.meta}>In: {tags.length ? tags.map(labelOf).join(', ') : 'All workspaces only'}</div>

      {readOnlyTab ? (
        <p role="status" className={css.note} data-testid="inbox-panel-readonly" style={{ marginTop: 12 }}>
          Read-only view. Actions stay disabled until you approve {restoreLabel}.
        </p>
      ) : (
        <>
          {suggestions.map((p) => (
            <div key={p.id} className={css.card} style={{ marginTop: 12 }} data-testid="suggestion">
              <div className={css.cardLabel}>SUGGESTION</div>
              <div>{p.rationale}</div>
              <div className={css.source}>{proposalSource(p)}</div>
              <Link to="/approvals" className={css.button}>Decide in Approvals</Link>
            </div>
          ))}

          <div style={{ marginTop: 16 }}>
            <StudyPanel key={mail.id} mailId={mail.id} tagOptions={tagOptions} />
          </div>
        </>
      )}
    </section>
  )
}
