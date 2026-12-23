// E4: Outbox and receipts screen (#77).
// Shows what left NamBox, when it ran, its outcome, and the provider's answer.
// An action outside NamBox writes a receipt, never a version.
import { useState } from 'react'
import type { ActionProposal, ActionType, AuditEvent } from '../../api/contract'
import { Link } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Outbox.module.css'

type Filter = 'all' | 'receipts' | 'failed' | 'waiting'

const ACTION_TITLES: Record<ActionType, string> = {
  'mail.reply': 'Reply to email',
  'mail.new': 'Send new email',
  'mail.forward': 'Forward email',
  'mail.archive': 'Archive email',
  'mail.label_add': 'Add Gmail label',
  'mail.label_remove': 'Remove Gmail label',
  'mail.mark_read': 'Mark email read',
  'mail.mark_unread': 'Mark email unread',
  'mail.save_draft': 'Save draft in Gmail',
  'mail.trash': 'Move email to Trash',
  'mail.delete_forever': 'Delete email forever',
  'mail.unspam': 'Rescue email from Spam',
  'mail.trash_batch': 'Move batch to Trash',
  'mail.untrash_batch': 'Restore batch from Trash',
  'pdf.file': 'File PDF',
  'file.cleanup': 'Clean up filed PDFs',
  'agent.handoff': 'Hand off to Agent project',
  'browser.open': 'Open in browser',
  'email.send': 'Send email',
  'archive.copy': 'Copy to archive',
  'trash.move': 'Move to Trash',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function describeAction(action: ActionProposal): string {
  const p = action.params
  const base = ACTION_TITLES[action.action_type]
  switch (action.action_type) {
    case 'mail.reply':
    case 'mail.new':
    case 'mail.save_draft':
    case 'email.send': {
      const to = Array.isArray(p.to) ? strList(p.to).join(', ') : str(p.to)
      const subject = str(p.subject).trim()
      if (to && subject) return `${base} to ${to} — "${subject}"`
      if (to) return `${base} to ${to}`
      if (subject) return `${base} — "${subject}"`
      return base
    }
    case 'mail.forward': {
      const to = strList(p.to).join(', ')
      return to ? `${base} to ${to}` : base
    }
    case 'mail.label_add':
    case 'mail.label_remove': {
      const label = str(p.label).trim()
      return label ? `${base}: ${label}` : base
    }
    case 'mail.trash_batch':
    case 'mail.untrash_batch': {
      const count = strList(p.mail_ids).length
      return `${base} (${count} ${count === 1 ? 'email' : 'emails'})`
    }
    case 'pdf.file': {
      const name = str(p.file_name).trim() || str(p.attachment_name).trim()
      const folder = str(p.folder).trim()
      if (folder && name) return `${base}: ${folder}/${name}`
      return name ? `${base}: ${name}` : base
    }
    case 'file.cleanup': {
      const folder = str(p.folder).trim()
      const count = Array.isArray(p.files) ? p.files.length : 0
      return folder ? `${base} in ${folder} (${count} ${count === 1 ? 'file' : 'files'})` : base
    }
    case 'archive.copy':
    case 'trash.move': {
      const dest = str(p.destination).trim()
      return dest ? `${base} (${dest})` : base
    }
    case 'browser.open': {
      const url = str(p.url).trim()
      return url ? `${base}: ${url}` : base
    }
    default:
      return base
  }
}

function formatWhen(iso: string | null): string {
  if (!iso) return 'Not yet'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function formatReceiptValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number' || typeof value === 'string') return String(value)
  if (Array.isArray(value)) return value.map(formatReceiptValue).filter(Boolean).join(', ')
  return JSON.stringify(value)
}

function receiptLabel(key: string): string {
  const labels: Record<string, string> = {
    provider: 'Provider',
    response: 'Provider answer',
    smtp_response: 'SMTP answer',
    message_id: 'Message ref',
    copied: 'Files copied',
    destination: 'Destination',
    already_gone: 'Already gone',
    path: 'Saved path',
  }
  return labels[key] ?? key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

function statusOf(action: ActionProposal, killSwitchOn: boolean): {
  kind: 'committed' | 'failed' | 'queued' | 'refused' | 'expired' | 'superseded' | 'waiting'
  label: string
} {
  if (action.outcome === 'committed') return { kind: 'committed', label: 'Done' }
  if (action.outcome === 'failed') return { kind: 'failed', label: 'Failed' }
  if (action.state === 'approved') {
    return {
      kind: 'queued',
      label: killSwitchOn ? 'Approved: paused by kill switch' : 'Approved — waiting to run',
    }
  }
  if (action.state === 'refused') return { kind: 'refused', label: 'Refused' }
  if (action.state === 'expired') return { kind: 'expired', label: 'Expired' }
  if (action.state === 'superseded') return { kind: 'superseded', label: 'Superseded' }
  return {
    kind: 'waiting',
    label: killSwitchOn ? 'Waiting: kill switch' : 'Waiting',
  }
}

function formatOrigin(origin: ActionProposal['origin'], onBehalfOf: string | null): string {
  if (origin === 'rule') return onBehalfOf ? `From the rule "${onBehalfOf}"` : 'From a rule'
  if (origin === 'agent') return 'From the AI'
  return 'Your request'
}

export function Outbox() {
  const actions = useApiData((api) => api.listActionProposals({ include: 'all' }), [])
  const audit = useApiData((api) => api.getAudit(), [])
  const killSwitch = useApiData((api) => api.getKillSwitch(), [])
  const [filter, setFilter] = useState<Filter>('all')

  const all = actions.data ?? []
  const auditByActionId = new Map<string, AuditEvent>()
  for (const event of audit.data ?? []) {
    if (event.outcome === 'conflicted') continue
    if (event.action_proposal_id && !auditByActionId.has(event.action_proposal_id)) {
      auditByActionId.set(event.action_proposal_id, event)
    }
  }

  const killSwitchOn = killSwitch.data?.on === true
  const receipts = all.filter((a) => a.state !== 'pending')
  const failed = all.filter((a) => a.outcome === 'failed')
  const waiting = all.filter((a) => a.state === 'pending')

  const shown =
    filter === 'all'
      ? all
      : filter === 'receipts'
        ? receipts
        : filter === 'failed'
          ? failed
          : waiting

  return (
    <div className={css.page}>
      <ScreenHeader
        eyebrow="OUTBOX"
        title="Outbox"
        right={<span className={css.pill}>An action outside NamBox writes a receipt, never a version</span>}
      />

      <div className={css.filters} role="group" aria-label="Outbox filters">
        <button type="button" className={css.filter} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
          All · {all.length}
        </button>
        <button
          type="button"
          className={css.filter}
          aria-pressed={filter === 'receipts'}
          onClick={() => setFilter('receipts')}
        >
          Receipts · {receipts.length}
        </button>
        <button
          type="button"
          className={css.filter}
          aria-pressed={filter === 'failed'}
          onClick={() => setFilter('failed')}
        >
          Failed · {failed.length}
        </button>
        <button
          type="button"
          className={css.filter}
          aria-pressed={filter === 'waiting'}
          onClick={() => setFilter('waiting')}
        >
          Waiting · {waiting.length}
        </button>
      </div>

      {actions.status === 'error' ? (
        <p role="alert" className={css.error}>Could not load the outbox and receipts.</p>
      ) : null}

      {actions.status === 'ready' && shown.length === 0 ? (
        <p className={css.note}>Nothing in this view yet.</p>
      ) : null}

      <div className={css.list} aria-label="Outbox items">
        {shown.map((action) => (
          <ReceiptCard
            key={action.id}
            action={action}
            auditEvent={auditByActionId.get(action.id)}
            killSwitchOn={killSwitchOn}
          />
        ))}
      </div>
    </div>
  )
}

function ReceiptCard({
  action,
  auditEvent,
  killSwitchOn,
}: {
  action: ActionProposal
  auditEvent: AuditEvent | undefined
  killSwitchOn: boolean
}) {
  const status = statusOf(action, killSwitchOn)
  const receiptEntries = Object.entries(action.receipt ?? auditEvent?.receipt ?? {})
    .map(([k, v]) => [receiptLabel(k), formatReceiptValue(v)] as const)
    .filter(([, v]) => v !== '')

  const cardClass =
    status.kind === 'committed'
      ? `${css.card} ${css.cardCommitted}`
      : status.kind === 'failed'
        ? `${css.card} ${css.cardFailed}`
        : css.card

  const badgeClass =
    status.kind === 'committed'
      ? `${css.badge} ${css.badgeOk}`
      : status.kind === 'failed' || status.kind === 'refused'
        ? `${css.badge} ${css.badgeDanger}`
        : status.kind === 'waiting' || status.kind === 'queued'
          ? `${css.badge} ${css.badgeWarn}`
          : css.badge

  const eyebrowLabel =
    status.kind === 'waiting'
      ? 'WAITING APPROVAL'
      : status.kind === 'queued'
        ? 'APPROVED'
        : status.kind === 'superseded'
          ? 'SUPERSEDED'
          : 'RECEIPT'

  const when = action.decided_at ?? auditEvent?.at ?? action.created_at
  const failureReason = status.kind === 'failed' ? auditEvent?.reason ?? null : null

  return (
    <article className={cardClass} data-testid={`outbox-item-${action.id}`} data-outcome={status.kind}>
      <div className={css.cardHead}>
        <div className={css.cardTitleGroup}>
          <div className={css.eyebrow}>
            {eyebrowLabel} · {formatOrigin(action.origin, action.on_behalf_of)}
          </div>
          <h2 className={css.cardTitle}>{describeAction(action)}</h2>
        </div>
        <span className={badgeClass}>{status.label}</span>
      </div>

      <div className={css.cardBody}>
        <p className={css.rationale}>{action.rationale}</p>

        {status.kind === 'failed' ? (
          <div role="alert" className={css.failureBox} data-testid="failed-receipt-notice">
            <strong>Failed</strong>
            {failureReason ? `: ${failureReason}.` : ': the outside provider did not accept this action.'} Nothing
            retries itself.
          </div>
        ) : null}

        <dl className={css.rows}>
          <dt>{status.kind === 'waiting' ? 'Created' : 'When'}</dt>
          <dd>{formatWhen(when)}</dd>

          {status.kind !== 'waiting' ? (
            <>
              <dt>Outcome</dt>
              <dd>{status.label}</dd>
            </>
          ) : null}

          {receiptEntries.map(([label, value]) => (
            <div key={label} style={{ display: 'contents' }}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}

          {status.kind === 'refused' && action.owner_note ? (
            <>
              <dt>Your note</dt>
              <dd>{action.owner_note}</dd>
            </>
          ) : null}

          <dt>Bound to</dt>
          <dd className={css.mono}>{action.action_hash}</dd>
        </dl>

        {status.kind === 'waiting' ? (
          <Link to="/approvals" className={css.linkButton}>
            Review in Approvals
          </Link>
        ) : status.kind === 'queued' ? (
          <p className={css.footerNote}>Approved and waiting for the outside action to finish.</p>
        ) : (
          <p className={css.footerNote}>Recorded in the audit log as a receipt; no record version was written.</p>
        )}
      </div>
    </article>
  )
}
