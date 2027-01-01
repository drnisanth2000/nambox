// E3: Approval cards screen (#76).
// Reviews pending content proposals and pending outside action proposals.
// Nothing leaves without explicit approval against the exact shown hash.
import { useMemo, useState, type ReactNode } from 'react'
import type {
  ActionProposal, ActionType, FacetChange, FacetDef, NamBoxApi, Proposal, ProposalItem, RecordView, RefusalReason, Registry,
} from '../../api/contract'
import { ApiError } from '../../api/errors'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Approvals.module.css'

async function loadMail(api: NamBoxApi): Promise<RecordView[]> {
  const rows: RecordView[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const result = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor })
    rows.push(...result.rows)
    cursor = result.next_cursor
    if (cursor !== null && seen.has(cursor)) break
    if (cursor !== null) seen.add(cursor)
  } while (cursor)
  return rows
}

export const ACTION_LABELS: Record<ActionType, string> = {
  'mail.reply': 'Reply to email',
  'mail.new': 'Send new email',
  'mail.forward': 'Forward email',
  'mail.archive': 'Archive email',
  'mail.label_add': 'Add Gmail label',
  'mail.label_remove': 'Remove Gmail label',
  'mail.mark_read': 'Mark email read',
  'mail.mark_unread': 'Mark email unread',
  'mail.save_draft': 'Save draft to Gmail',
  'mail.trash': 'Move email to Trash',
  'mail.delete_forever': 'Delete email forever',
  'mail.unspam': 'Rescue email from Spam',
  'mail.unsubscribe': 'Unsubscribe from sender',
  'mail.trash_batch': 'Move batch to Trash',
  'mail.untrash_batch': 'Restore batch from Trash',
  'pdf.file': 'File PDF',
  'file.cleanup': 'Clean up filed PDFs',
  'agent.handoff': 'Hand off to Agent project',
  'zoho.file_deal': 'File deal to Zoho',
  'doc.export_gdrive': 'Export document to Google Drive',
  'mcp.capture': 'Save MCP capture note',
  'mcp.task': 'Save MCP task',
  'mcp.reply_draft': 'Save MCP reply draft',
  'context.update_diff': 'Update context overlay',
  'creator.approve_production': 'Approve Creator episode production',
  'creator.publish_episode': 'Publish Creator episode & syndicate blog',
  'browser.open': 'Open in browser',
  'email.send': 'Send email',
  'archive.copy': 'Copy to archive',
  'trash.move': 'Move to Trash',
}

const OUTGOING_MAIL_TYPES: ReadonlySet<ActionType> = new Set([
  'mail.reply',
  'mail.new',
  'mail.forward',
  'mail.save_draft',
])

const TRASH_TYPES: ReadonlySet<ActionType> = new Set([
  'mail.trash',
  'mail.trash_batch',
  'trash.move',
])

const REFUSAL_REASONS: { value: RefusalReason; label: string }[] = [
  { value: 'not_wanted', label: 'Not wanted' },
  { value: 'wrong', label: 'Wrong' },
  { value: 'not_now', label: 'Not now' },
]

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function describeMail(id: string, mailById: ReadonlyMap<string, RecordView>): string {
  const rec = id ? mailById.get(id) : undefined
  if (!rec) return 'Selected email in Gmail'
  const subject = str(rec.current.fields.title).trim()
  const sender = str(rec.current.fields.sender).trim()
  if (subject && sender) return `${subject} — ${sender}`
  if (subject) return subject
  if (sender) return `Email from ${sender}`
  return 'Selected email in Gmail'
}

function formatOrigin(origin: string, onBehalfOf: string | null): string {
  if (origin === 'rule') return onBehalfOf ? `From the rule "${onBehalfOf}"` : 'From a rule'
  if (origin === 'agent') return 'From the AI'
  if (origin === 'revert') return 'An undo'
  if (origin === 'owner_edit') return 'Your own edit'
  return 'Your request'
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'empty'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map(formatValue).join(', ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function facetLabel(key: string, facets: FacetDef[]): string {
  if (key === 'body') return 'Body'
  if (key === 'trashed') return 'Trashed'
  const def = facets.find((f) => f.key === key)
  if (def) return def.label
  return key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

export function kindLabel(key: string, registry: Registry | undefined): string {
  const def = registry?.kinds.find((k) => k.key === key)
  if (def) return def.label
  return key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

export function itemTitle(item: ProposalItem, registry: Registry | undefined): string {
  const title = str(item.fields.title).trim()
  if (title) return title
  return `Untitled ${kindLabel(item.kind, registry).toLowerCase()}`
}

function hasSendAsProblem(action: ActionProposal): boolean {
  if (!OUTGOING_MAIL_TYPES.has(action.action_type)) return false
  const from = str(action.params.from_address).trim()
  if (!from) return true
  if (action.params.send_as_verified === false) return true
  if (action.params.send_as_configured === false) return true
  return false
}

function formatPdfTarget(params: Record<string, unknown>): { folder: string; target: string; afterUnlock: boolean } {
  const folder = str(params.folder).trim()
  const fileName = params.file_name
  const passwordProtected = params.password_protected === true
  if (passwordProtected || fileName === null || typeof fileName !== 'string' || fileName.trim() === '') {
    return { folder, target: 'date set after unlock', afterUnlock: true }
  }
  const cleanFolder = folder.replace(/\/+$/, '')
  const cleanName = fileName.replace(/^\/+/, '')
  return { folder, target: cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName, afterUnlock: false }
}

function formatError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'kill_switch':
        return 'Blocked: the kill switch is on. Turn it off before approving outside actions.'
      case 'base_moved':
      case 'record_moved':
        return 'Conflict: this record changed after the proposal was built, so nothing was written.'
      case 'already_created':
        return 'Conflict: this record already exists, so nothing was written.'
      case 'proposal_expired':
        return 'Expired: this proposal passed its window and can no longer be approved.'
      case 'proposal_not_pending':
        return 'Already decided: this proposal is no longer waiting.'
      case 'hash_mismatch':
        return 'Hash mismatch: what was shown no longer matches the proposal. Refresh and review again.'
      default:
        return err.message
    }
  }
  return err instanceof Error ? err.message : 'Something went wrong.'
}

export function Approvals() {
  const proposals = useApiData((api) => api.listProposals(), [])
  const actions = useApiData((api) => api.listActionProposals(), [])
  const registry = useApiData((api) => api.getRegistry(), [])
  const killSwitch = useApiData((api) => api.getKillSwitch(), [])
  const mails = useApiData(loadMail, [])

  const mailById = useMemo(() => new Map((mails.data ?? []).map((m) => [m.id, m])), [mails.data])
  const pendingProposals = proposals.data ?? []
  const pendingActions = actions.data ?? []
  const killSwitchOn = killSwitch.data?.on === true
  const killSwitchReady = killSwitch.status === 'ready'
  const totalPending = pendingProposals.length + pendingActions.length

  const summaryText =
    proposals.status === 'loading' && actions.status === 'loading' && !proposals.data && !actions.data
      ? 'Loading…'
      : totalPending === 0
        ? 'Nothing waiting'
        : `${totalPending} waiting`

  return (
    <div className={css.page}>
      <ScreenHeader
        eyebrow="APPROVALS"
        title="Approvals"
        right={<span className={css.summary}>{summaryText}</span>}
      />

      {killSwitchOn ? (
        <div role="status" className={css.banner} data-testid="kill-switch-banner">
          <strong>Kill switch is on</strong>
          Outside actions cannot be approved while the kill switch is on. Refusals and content proposals still work.
        </div>
      ) : null}

      {killSwitch.status === 'error' ? (
        <p role="alert" className={css.error}>Could not read the kill switch state. Outside actions are disabled until it loads.</p>
      ) : null}

      <section className={css.section} aria-label="Outside action proposals">
        <div className={css.sectionHeader}>
          <h2 className={css.sectionTitle}>Outside actions</h2>
          <span className={css.sectionMeta}>
            {pendingActions.length === 1 ? '1 waiting' : `${pendingActions.length} waiting`}
          </span>
        </div>

        {actions.status === 'error' ? (
          <p role="alert" className={css.error}>Could not load pending outside actions.</p>
        ) : null}

        {actions.status === 'ready' && pendingActions.length === 0 ? (
          <p className={css.note}>No outside actions waiting for approval.</p>
        ) : null}

        <div className={css.cards}>
          {pendingActions.map((action) => (
            <ActionCard
              key={action.id}
              action={action}
              killSwitchOn={killSwitchOn}
              killSwitchReady={killSwitchReady}
              mailById={mailById}
            />
          ))}
        </div>
      </section>

      <section className={css.section} aria-label="Content proposals">
        <div className={css.sectionHeader}>
          <h2 className={css.sectionTitle}>Record changes</h2>
          <span className={css.sectionMeta}>
            {pendingProposals.length === 1 ? '1 waiting' : `${pendingProposals.length} waiting`}
          </span>
        </div>

        {proposals.status === 'error' ? (
          <p role="alert" className={css.error}>Could not load pending record changes.</p>
        ) : null}

        {proposals.status === 'ready' && pendingProposals.length === 0 ? (
          <p className={css.note}>No record changes waiting for approval.</p>
        ) : null}

        <div className={css.cards}>
          {pendingProposals.map((proposal) => (
            <ProposalCard key={proposal.id} proposal={proposal} registry={registry.data} />
          ))}
        </div>
      </section>
    </div>
  )
}

function RefuseForm({
  idPrefix,
  busy,
  onCancel,
  onSubmit,
}: {
  idPrefix: string
  busy: boolean
  onCancel: () => void
  onSubmit: (reason: RefusalReason, note: string) => Promise<void>
}) {
  const [reason, setReason] = useState<RefusalReason>('not_wanted')
  const [note, setNote] = useState('')

  return (
    <form
      className={css.refuseForm}
      aria-label="Refuse proposal"
      onSubmit={(e) => {
        e.preventDefault()
        void onSubmit(reason, note)
      }}
    >
      <fieldset>
        <legend>Reason for refusal</legend>
        {REFUSAL_REASONS.map((r) => (
          <label key={r.value}>
            <input
              type="radio"
              name={`${idPrefix}-reason`}
              value={r.value}
              checked={reason === r.value}
              onChange={() => setReason(r.value)}
            />
            {r.label}
          </label>
        ))}
      </fieldset>

      <label className={css.noteLabel}>
        Note (optional)
        <input
          type="text"
          className={css.noteInput}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Add a short note for your own record"
        />
      </label>

      <div className={css.actions}>
        <button type="submit" className={`${css.button} ${css.dangerButton}`} disabled={busy}>
          Confirm refusal
        </button>
        <button type="button" className={css.button} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function ProposalCard({ proposal, registry }: { proposal: Proposal; registry: Registry | undefined }) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [refusing, setRefusing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const facets = registry?.facets ?? []
  // Capture the exact content_hash list shown on this card.
  const shownHashes = proposal.items.map((item) => item.content_hash)

  const title =
    proposal.items.length === 1
      ? itemTitle(proposal.items[0]!, registry)
      : `${proposal.items.length} records — all or none`

  async function onApprove() {
    setBusy(true)
    setError(null)
    try {
      await callWrite((key) => api.approveProposal(proposal.id, shownHashes, key))
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(false)
    }
  }

  async function onRefuse(reason: RefusalReason, note: string) {
    setBusy(true)
    setError(null)
    try {
      await callWrite((key) => api.refuseProposal(proposal.id, reason, note, key))
      setRefusing(false)
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className={css.card} data-testid={`proposal-card-${proposal.id}`}>
      <div className={css.cardTop}>
        <div className={css.cardTitleGroup}>
          <div className={css.eyebrow}>RECORD CHANGE · {formatOrigin(proposal.origin, proposal.on_behalf_of)}</div>
          <h3 className={css.cardTitle}>{title}</h3>
          <p className={css.rationale}>{proposal.rationale}</p>
        </div>
        <div className={css.badges}>
          <span className={css.badge}>
            {proposal.items.length === 1 ? '1 item' : `${proposal.items.length} items`}
          </span>
        </div>
      </div>

      <div className={css.items}>
        {proposal.items.map((item) => (
          <div key={item.record_id} className={css.itemBox}>
            <div className={css.itemHead}>
              <span>{itemTitle(item, registry)}</span>
              <span className={css.itemKind}>{kindLabel(item.kind, registry)}</span>
            </div>
            <div className={css.changes}>
              {item.changes.map((c: FacetChange) => (
                <div key={c.facet} className={css.changeRow}>
                  <span className={css.facetName}>{facetLabel(c.facet, facets)}</span>
                  <span className={css.oldVal}>{formatValue(c.old)}</span>
                  <span className={css.arrow} aria-hidden="true">→</span>
                  <span className={css.newVal}>{formatValue(c.new)}</span>
                </div>
              ))}
              <div className={css.hashRow}>
                <span className={css.hashLabel}>Content hash</span>
                <code className={css.hashValue}>{item.content_hash}</code>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className={css.actions}>
        <button
          type="button"
          className={`${css.button} ${css.primary}`}
          disabled={busy}
          onClick={() => void onApprove()}
        >
          {proposal.items.length > 1 ? `Approve all ${proposal.items.length}` : 'Approve'}
        </button>
        {!refusing ? (
          <button
            type="button"
            className={`${css.button} ${css.dangerButton}`}
            disabled={busy}
            onClick={() => {
              setError(null)
              setRefusing(true)
            }}
          >
            Refuse
          </button>
        ) : null}
      </div>

      {refusing ? (
        <RefuseForm
          idPrefix={`proposal-${proposal.id}`}
          busy={busy}
          onCancel={() => setRefusing(false)}
          onSubmit={onRefuse}
        />
      ) : null}

      {error ? <p role="alert" className={css.error}>{error}</p> : null}
    </article>
  )
}

export function ActionParams({
  action,
  mailById,
}: {
  action: ActionProposal
  mailById: ReadonlyMap<string, RecordView>
}) {
  const p = action.params
  const rows: { label: string; value: ReactNode }[] = []

  switch (action.action_type) {
    case 'mail.reply':
    case 'mail.new':
    case 'mail.forward':
    case 'mail.save_draft': {
      const from = str(p.from_address).trim()
      const to = strList(p.to)
      const cc = strList(p.cc)
      const subject = str(p.subject).trim()
      const body = str(p.body)
      rows.push({ label: 'From', value: from || '(missing)' })
      rows.push({ label: 'To', value: to.length ? to.join(', ') : '(none)' })
      if (cc.length) rows.push({ label: 'Cc', value: cc.join(', ') })
      if (subject) rows.push({ label: 'Subject', value: subject })
      rows.push({ label: 'Message', value: <span className={css.bodyPreview}>{body}</span> })
      break
    }
    case 'mail.archive':
    case 'mail.mark_read':
    case 'mail.mark_unread':
    case 'mail.trash':
    case 'mail.delete_forever': {
      const targetId = str(p.mail_id) || action.about_record_id || ''
      rows.push({ label: 'Email', value: describeMail(targetId, mailById) })
      if (str(p.after_action_id)) {
        rows.push({ label: 'Order', value: 'Waits for the linked filing action to finish first' })
      }
      break
    }
    case 'mail.unspam': {
      const sender = str(p.sender).trim() || str(p.sender_domain).trim() || '(unknown sender)'
      const subject = str(p.subject_preview).trim()
      const targetFolder = str(p.target_folder).trim() || 'INBOX'
      const spf = str(p.auth_spf).trim()
      const dkim = str(p.auth_dkim).trim()
      const dmarc = str(p.auth_dmarc).trim()
      rows.push({ label: 'From', value: sender })
      if (subject) rows.push({ label: 'Subject', value: subject })
      rows.push({
        label: 'Move to',
        value: targetFolder === '[Gmail]/All Mail' ? 'All Mail (archive)' : 'Inbox (out of Spam)',
      })
      if (spf || dkim || dmarc) {
        rows.push({
          label: 'Verification',
          value: `SPF: ${spf || 'none'} · DKIM: ${dkim || 'none'} · DMARC: ${dmarc || 'none'}`,
        })
      }
      break
    }
    case 'mail.unsubscribe': {
      const targetId = str(p.mail_id) || action.about_record_id || ''
      const targetDomain = str(p.target_domain).trim()
      const fromAddress = str(p.from_address).trim()
      rows.push({ label: 'Email', value: describeMail(targetId, mailById) })
      if (targetDomain) rows.push({ label: 'Target domain', value: targetDomain })
      if (fromAddress) rows.push({ label: 'From', value: fromAddress })
      rows.push({
        label: 'Mute rule',
        value: p.create_mute_rule === true
          ? 'Create local mute rule + move to Bin (30d)'
          : 'No local mute rule',
      })
      break
    }
    case 'mail.label_add':
    case 'mail.label_remove': {
      const targetId = str(p.mail_id) || action.about_record_id || ''
      rows.push({ label: 'Label', value: str(p.label) })
      rows.push({ label: 'Email', value: describeMail(targetId, mailById) })
      break
    }
    case 'mail.trash_batch': {
      const ids = strList(p.mail_ids)
      const labels = ids.map((id) => describeMail(id, mailById))
      rows.push({
        label: 'Emails',
        value: (
          <div>
            <div>{ids.length} {ids.length === 1 ? 'email' : 'emails'} in this exact list</div>
            {labels.length > 0 ? (
              <ul className={css.fileList}>
                {labels.map((label, idx) => (
                  <li key={`${ids[idx]}-${idx}`}>{label}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ),
      })
      rows.push({ label: 'Scope', value: 'Only these emails are moved; newly arrived mail is never swept in.' })
      break
    }
    case 'mail.untrash_batch': {
      const ids = strList(p.mail_ids)
      const labels = ids.map((id) => describeMail(id, mailById))
      rows.push({
        label: 'Emails',
        value: (
          <div>
            <div>{ids.length} {ids.length === 1 ? 'email' : 'emails'} to restore from Trash</div>
            {labels.length > 0 ? (
              <ul className={css.fileList}>
                {labels.map((label, idx) => (
                  <li key={`${ids[idx]}-${idx}`}>{label}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ),
      })
      break
    }
    case 'pdf.file': {
      const pdf = formatPdfTarget(p)
      rows.push({ label: 'Attachment', value: str(p.attachment_name) })
      rows.push({ label: 'Target folder', value: pdf.folder })
      rows.push({ label: 'File path', value: pdf.target })
      if (p.password_protected === true) {
        rows.push({ label: 'Password', value: 'Password-protected — unlocked on your Mac after approval' })
      }
      if (str(p.attachment_hash)) {
        rows.push({ label: 'Attachment hash', value: <code className={css.hashValue}>{str(p.attachment_hash)}</code> })
      }
      break
    }
    case 'file.cleanup': {
      const files = Array.isArray(p.files) ? p.files : []
      rows.push({ label: 'Folder', value: str(p.folder) })
      rows.push({
        label: 'Files to delete',
        value: (
          <ul className={css.fileList}>
            {files.map((f, idx) => {
              const path = f && typeof f === 'object' ? str((f as Record<string, unknown>).path) : ''
              return <li key={`${path}-${idx}`}>{path}</li>
            })}
          </ul>
        ),
      })
      break
    }
    case 'agent.handoff': {
      const doc = p.document === 'bank_statement' ? 'Bank statement' : p.document === 'invoice' ? 'Invoice' : str(p.document)
      rows.push({ label: 'Document', value: doc })
      rows.push({ label: 'Destination', value: 'Opens in your Agent project for Zoho import' })
      break
    }
    case 'zoho.file_deal': {
      const formatInr = (paise: unknown): string => {
        if (typeof paise !== 'number' || !Number.isFinite(paise)) return '—'
        const sign = paise < 0 ? '-' : ''
        const abs = Math.abs(Math.round(paise))
        const rupees = Math.floor(abs / 100)
        const rem = abs % 100
        return `${sign}₹${rupees.toLocaleString('en-IN')}.${String(rem).padStart(2, '0')}`
      }
      if (str(p.deal_title) || str(p.deal_record_id)) {
        rows.push({ label: 'Deal', value: str(p.deal_title) || str(p.deal_record_id) })
      }
      rows.push({ label: 'Customer', value: str(p.customer_name) })
      rows.push({ label: 'Sale amount', value: formatInr(p.sale_amount_paise) })
      rows.push({ label: 'Vendor cost', value: formatInr(p.vendor_cost_paise) })
      rows.push({ label: 'GST & fees', value: formatInr(p.gst_fees_paise) })
      rows.push({ label: 'Net margin', value: formatInr(p.net_margin_paise) })
      if (str(p.invoice_number)) rows.push({ label: 'Invoice', value: str(p.invoice_number) })
      if (str(p.po_number)) rows.push({ label: 'PO', value: str(p.po_number) })
      if (str(p.phone_context_note)) rows.push({ label: 'Phone context', value: str(p.phone_context_note) })
      break
    }
    case 'doc.export_gdrive': {
      rows.push({ label: 'Document', value: str(p.title) })
      rows.push({ label: 'Format', value: str(p.format) })
      rows.push({ label: 'Folder', value: str(p.folder) })
      rows.push({ label: 'File name', value: str(p.file_name) })
      if (str(p.suggested_category)) rows.push({ label: 'Category', value: str(p.suggested_category) })
      if (typeof p.markdown_body === 'string' && p.markdown_body.trim()) {
        rows.push({
          label: 'Document preview',
          value: (
            <pre
              style={{
                margin: 0,
                whiteSpace: 'pre-wrap',
                fontFamily: 'inherit',
                maxHeight: 220,
                overflowY: 'auto',
              }}
            >
              {p.markdown_body}
            </pre>
          ),
        })
      }
      break
    }
    case 'creator.approve_production': {
      const avatarPct = typeof p.avatar_screen_ratio === 'number'
        ? `${Math.round(p.avatar_screen_ratio * 100)}%`
        : '—'
      const durationMin = typeof p.total_duration_seconds === 'number'
        ? `${(p.total_duration_seconds / 60).toFixed(1)} min`
        : '—'
      rows.push({ label: 'Episode', value: `${str(p.episode_code)} — ${str(p.title)}` })
      rows.push({ label: 'Pillar & theme', value: `${str(p.pillar)} · ${str(p.visual_theme)}` })
      if (str(p.course_or_book_module)) {
        rows.push({ label: 'Course / Book', value: str(p.course_or_book_module) })
      }
      rows.push({ label: 'Folder', value: str(p.folder_path) })
      const sceneCount = typeof p.scene_count === 'number' ? String(p.scene_count) : '—'
      const estCredits = typeof p.estimated_heygen_credits === 'number' ? String(p.estimated_heygen_credits) : '—'
      const maxCredits = typeof p.max_credits_per_episode === 'number' ? String(p.max_credits_per_episode) : '—'
      const verifiedCites = typeof p.verified_citations === 'number' ? String(p.verified_citations) : '0'
      rows.push({ label: 'Pacing', value: `${sceneCount} scenes · ${durationMin} · Avatar 6 ${avatarPct}` })
      rows.push({
        label: 'HeyGen credits',
        value: `${estCredits} / ${maxCredits} episode cap`,
      })
      rows.push({
        label: 'Citation check',
        value: p.citation_check_passed === true
          ? `PASSED (${verifiedCites} verified citations)`
          : 'BLOCKED — unverified claims',
      })
      rows.push({
        label: 'ASCI SGI / AI media',
        value: p.contains_synthetic_media === true
          ? (p.sgi_disclosure_attached === true ? 'Synthetic — ASCI SGI & YouTube flag attached' : 'Synthetic — SGI DISCLOSURE MISSING')
          : 'None',
      })
      rows.push({
        label: 'Brand deal / ASCI-FTC',
        value: p.is_brand_deal === true
          ? (p.disclosure_attached === true ? 'Sponsored — ASCI/FTC disclosure attached' : 'Sponsored — DISCLOSURE MISSING')
          : 'Editorial (non-sponsored)',
      })
      if (typeof p.affiliate_count === 'number') {
        rows.push({ label: 'Affiliate links', value: `${p.affiliate_count} matched (ASCI/FTC disclosed)` })
      }
      if (Array.isArray(p.target_platforms) && p.target_platforms.length > 0) {
        rows.push({ label: 'Target platforms', value: p.target_platforms.join(', ') })
      }
      if (str(p.storyboard_sha256)) {
        rows.push({ label: 'Storyboard hash', value: `${str(p.storyboard_sha256).slice(0, 16)}…` })
      }
      if (str(p.docx_sha256)) {
        rows.push({ label: 'Script .docx hash', value: `${str(p.docx_sha256).slice(0, 16)}…` })
      }
      break
    }
    case 'creator.publish_episode': {
      const fmtNum = (v: unknown) => (typeof v === 'number' ? String(v) : '—')
      rows.push({ label: 'Episode', value: `${str(p.episode_code)} — ${str(p.title)}` })
      rows.push({
        label: 'Rendered pack',
        value: `16:9 Master · ${fmtNum(p.shorts_count)} Shorts · ${fmtNum(p.carousel_slides_count)} Carousel slides · ${fmtNum(p.thumbnail_variants_count)} A/B thumbnails`,
      })
      rows.push({
        label: 'ASCI SGI / AI media',
        value: p.contains_synthetic_media === true
          ? (p.sgi_disclosure_attached === true ? 'Synthetic — ASCI SGI & YouTube flag attached' : 'Synthetic — SGI DISCLOSURE MISSING')
          : 'None',
      })
      rows.push({
        label: 'Brand deal / ASCI-FTC',
        value: p.is_brand_deal === true
          ? (p.disclosure_attached === true ? 'Sponsored — ASCI/FTC disclosure attached' : 'Sponsored — DISCLOSURE MISSING')
          : 'Editorial (non-sponsored)',
      })
      if (Array.isArray(p.target_platforms) && p.target_platforms.length > 0) {
        rows.push({ label: 'Publish to', value: p.target_platforms.join(', ') })
      }
      rows.push({ label: 'Auto-archive to', value: str(p.archive_path) })
      if (str(p.youtube_mp4_sha256)) {
        rows.push({ label: 'Master MP4 hash', value: `${str(p.youtube_mp4_sha256).slice(0, 16)}…` })
      }
      break
    }
    case 'mcp.capture': {
      if (str(p.title)) rows.push({ label: 'Title', value: str(p.title) })
      if (str(p.workspace)) rows.push({ label: 'Workspace', value: str(p.workspace) })
      if (str(p.mcp_client_name)) rows.push({ label: 'MCP client', value: str(p.mcp_client_name) })
      if (str(p.text)) rows.push({ label: 'Note', value: str(p.text) })
      break
    }
    case 'mcp.task': {
      if (str(p.title)) rows.push({ label: 'Task', value: str(p.title) })
      if (str(p.workspace)) rows.push({ label: 'Workspace', value: str(p.workspace) })
      if (str(p.mcp_client_name)) rows.push({ label: 'MCP client', value: str(p.mcp_client_name) })
      if (str(p.due_at)) rows.push({ label: 'Due', value: str(p.due_at) })
      if (str(p.waiting_on)) rows.push({ label: 'Waiting on', value: str(p.waiting_on) })
      if (str(p.notes)) rows.push({ label: 'Notes', value: str(p.notes) })
      break
    }
    case 'mcp.reply_draft': {
      const targetId = str(p.mail_id) || action.about_record_id || ''
      const hasLoadedTarget = Boolean(targetId && mailById.has(targetId))
      rows.push({
        label: 'Target mail',
        value: hasLoadedTarget ? describeMail(targetId, mailById) : 'Target mail details not loaded',
      })
      if (str(p.subject)) rows.push({ label: 'Proposed reply subject', value: str(p.subject) })
      if (str(p.workspace)) rows.push({ label: 'Workspace', value: str(p.workspace) })
      if (str(p.mcp_client_name)) rows.push({ label: 'MCP client', value: str(p.mcp_client_name) })
      if (str(p.body)) rows.push({ label: 'Draft reply', value: str(p.body) })
      break
    }
    case 'context.update_diff': {
      const kind = p.target_kind === 'department' ? 'Department' : 'Workspace'
      const scope = str(p.department_key)
        ? `${str(p.workspace_key)} / ${str(p.department_key)}`
        : str(p.workspace_key)
      const removed = strList(p.removed_lines)
      const added = strList(p.added_lines)
      rows.push({ label: 'Target', value: `${kind}: ${scope}` })
      if (str(p.title)) rows.push({ label: 'Title', value: str(p.title) })
      if (removed.length > 0) {
        rows.push({
          label: 'Removed',
          value: (
            <ul className={css.fileList}>
              {removed.map((line, idx) => (
                <li key={`rem-${idx}`}>- {line}</li>
              ))}
            </ul>
          ),
        })
      }
      if (added.length > 0) {
        rows.push({
          label: 'Added',
          value: (
            <ul className={css.fileList}>
              {added.map((line, idx) => (
                <li key={`add-${idx}`}>+ {line}</li>
              ))}
            </ul>
          ),
        })
      }
      if (removed.length === 0 && added.length === 0 && typeof p.before_text === 'string' && typeof p.after_text === 'string' && p.before_text !== p.after_text) {
        rows.push({
          label: 'Before',
          value: <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{p.before_text}</pre>,
        })
        rows.push({
          label: 'After',
          value: <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{p.after_text}</pre>,
        })
      }
      rows.push({ label: 'Apply', value: 'Approved context diffs apply from Settings.' })
      break
    }
    case 'browser.open': {
      rows.push({ label: 'Link', value: str(p.url) })
      break
    }
    case 'email.send': {
      const to = Array.isArray(p.to) ? strList(p.to).join(', ') : str(p.to)
      rows.push({ label: 'To', value: to })
      if (str(p.subject)) rows.push({ label: 'Subject', value: str(p.subject) })
      if (str(p.body)) rows.push({ label: 'Message', value: <span className={css.bodyPreview}>{str(p.body)}</span> })
      break
    }
    case 'archive.copy': {
      rows.push({ label: 'Destination', value: str(p.destination) })
      break
    }
    case 'trash.move': {
      rows.push({ label: 'Target', value: str(p.destination) || 'Gmail Trash' })
      break
    }
  }

  return (
    <dl className={css.params}>
      {rows.map((r) => (
        <div key={r.label} style={{ display: 'contents' }}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ActionCard({
  action,
  killSwitchOn,
  killSwitchReady,
  mailById,
}: {
  action: ActionProposal
  killSwitchOn: boolean
  killSwitchReady: boolean
  mailById: ReadonlyMap<string, RecordView>
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [refusing, setRefusing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Capture the exact action_hash shown on this card.
  const shownHash = action.action_hash
  const isDeleteForever = action.action_type === 'mail.delete_forever'
  const isTrash = TRASH_TYPES.has(action.action_type)
  const sendAsBlocked = hasSendAsProblem(action)
  const approveDisabled = busy || killSwitchOn || !killSwitchReady || sendAsBlocked

  async function onApprove() {
    if (killSwitchOn || !killSwitchReady) return
    setBusy(true)
    setError(null)
    try {
      await callWrite((key) => api.approveAction(action.id, shownHash, key))
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(false)
    }
  }

  async function onRefuse(reason: RefusalReason, note: string) {
    setBusy(true)
    setError(null)
    try {
      await callWrite((key) => api.refuseAction(action.id, reason, note, key))
      setRefusing(false)
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article
      className={`${css.card} ${isDeleteForever ? css.cardDanger : ''}`}
      data-testid={`action-card-${action.id}`}
      data-action-type={action.action_type}
    >
      <div className={css.cardTop}>
        <div className={css.cardTitleGroup}>
          <div className={css.eyebrow}>OUTSIDE ACTION · {formatOrigin(action.origin, action.on_behalf_of)}</div>
          <h3 className={css.cardTitle}>{ACTION_LABELS[action.action_type]}</h3>
          <p className={css.rationale}>{action.rationale}</p>
        </div>
        <div className={css.badges}>
          {isTrash ? <span className={`${css.badge} ${css.badgeOk}`}>Recoverable</span> : null}
          {isDeleteForever ? <span className={`${css.badge} ${css.badgeDanger}`}>Permanent</span> : null}
          {killSwitchOn ? <span className={`${css.badge} ${css.badgeDanger}`}>Blocked by kill switch</span> : null}
        </div>
      </div>

      {isTrash ? (
        <div className={`${css.notice} ${css.noticeOk}`}>
          Recoverable in Gmail Trash (kept for 30 days).
        </div>
      ) : null}

      {isDeleteForever ? (
        <div className={`${css.notice} ${css.noticeDanger}`}>
          Permanent — cannot be undone. Not recoverable. Delete forever is always approved one email at a time.
        </div>
      ) : null}

      {sendAsBlocked ? (
        <div role="alert" className={`${css.notice} ${css.noticeDanger}`} data-testid="send-as-warning">
          Send-as warning: the From address is missing or not verified in Gmail&apos;s send-as list. Set it up in Gmail
          and try again, or switch this message to your personal address in a new proposal.
        </div>
      ) : null}

      <ActionParams action={action} mailById={mailById} />

      <div className={css.hashRow}>
        <span className={css.hashLabel}>Action hash</span>
        <code className={css.hashValue}>{shownHash}</code>
      </div>

      <div className={css.actions}>
        <button
          type="button"
          className={`${css.button} ${isDeleteForever ? css.dangerButton : css.primary}`}
          disabled={approveDisabled}
          onClick={() => void onApprove()}
        >
          {isDeleteForever ? 'Approve permanent delete' : 'Approve'}
        </button>
        {!refusing ? (
          <button
            type="button"
            className={`${css.button} ${css.dangerButton}`}
            disabled={busy}
            onClick={() => {
              setError(null)
              setRefusing(true)
            }}
          >
            Refuse
          </button>
        ) : null}
      </div>

      {refusing ? (
        <RefuseForm
          idPrefix={`action-${action.id}`}
          busy={busy}
          onCancel={() => setRefusing(false)}
          onSubmit={onRefuse}
        />
      ) : null}

      {error ? <p role="alert" className={css.error}>{error}</p> : null}
    </article>
  )
}
