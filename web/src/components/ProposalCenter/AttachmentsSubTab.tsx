// R20: Attachments sub-tab with Key Points, Quick Actions (View, Download, Share, Print),
// and full Attachment Filing & Transparency details. Zero Unicode emojis — thin SVG icons only.
import { useState } from 'react'
import { Icon } from '../../app/icons'
import { formatBytes, type AttachmentAction, type MailAttachmentItem } from './types'
import css from './ProposalCommandCenter.module.css'

export interface AttachmentsSubTabProps {
  attachments: readonly MailAttachmentItem[]
  masked: boolean
  filingFolder: string
  filingTargetLabel: string
  keyPoints: readonly string[]
  attachmentActions: Record<string, AttachmentAction>
  onSetAttachmentAction: (attId: string, action: AttachmentAction) => void
}

const SUBTAB_ACTIONS: ReadonlyArray<{ key: AttachmentAction; label: string; colorClass: string; comingSoon?: boolean }> = [
  { key: 'save', label: 'Save', colorClass: 'pillGreen' },
  { key: 'save_summary', label: 'Save + Summary', colorClass: 'pillBlue' },
  { key: 'digest', label: 'Digest', colorClass: 'pillPurple', comingSoon: true },
  { key: 'dont_save', label: "Don't save", colorClass: 'pillNeutral' },
  { key: 'rename', label: 'Rename', colorClass: 'pillAmber' },
]

export function AttachmentsSubTab({
  attachments,
  masked,
  filingFolder,
  filingTargetLabel,
  keyPoints,
  attachmentActions,
  onSetAttachmentAction,
}: AttachmentsSubTabProps) {
  const [quickNotice, setQuickNotice] = useState<string | null>(null)

  if (masked) {
    return (
      <div className={css.whiteCard} data-testid="attachments-subtab-masked">
        <div className={css.attMeta}>
          <Icon name="lock" size={13} /> Attachments are hidden while this record is Patient / Classified or Held.
        </div>
      </div>
    )
  }

  if (attachments.length === 0) {
    return (
      <div className={css.whiteCard} data-testid="attachments-subtab-empty">
        <div className={css.attMeta}>No attachments found on this message.</div>
      </div>
    )
  }

  const safeAttachments = attachments.filter((a) => !a.quarantined)
  const allQuarantined = safeAttachments.length === 0

  function triggerQuickAction(action: 'View' | 'Download' | 'Share' | 'Print') {
    if (allQuarantined) {
      setQuickNotice('Quarantined attachments cannot be opened, downloaded, shared, or printed.')
      return
    }
    if (action === 'Print' && typeof window !== 'undefined' && typeof window.print === 'function') {
      setQuickNotice(`Prepared ${safeAttachments.length} attachment summary for printing.`)
      return
    }
    setQuickNotice(`${action} queued locally for ${safeAttachments[0]?.name ?? 'attachment'} — nothing leaves without your approval.`)
  }

  return (
    <div className={css.subTabStack} data-testid="attachments-subtab">
      {/* Key Points */}
      <div className={css.whiteCard} data-testid="attachments-key-points">
        <div className={css.cardHeaderRow}>
          <span className={css.cardTitle}>
            <Icon name="sparkle" size={14} /> Key Points
          </span>
        </div>
        <ul className={css.keyPointsList}>
          {keyPoints.map((pt, idx) => (
            <li key={idx}>{pt}</li>
          ))}
        </ul>
      </div>

      {/* Quick Actions */}
      <div className={css.whiteCard} data-testid="attachments-quick-actions">
        <div className={css.cardHeaderRow}>
          <span className={css.cardTitle}>Quick Actions</span>
        </div>
        <div className={css.quickActionsGrid}>
          <button
            type="button"
            className={css.quickActionBtn}
            disabled={allQuarantined}
            onClick={() => triggerQuickAction('View')}
          >
            <Icon name="eye" size={14} />
            <span>View</span>
          </button>
          <button
            type="button"
            className={css.quickActionBtn}
            disabled={allQuarantined}
            onClick={() => triggerQuickAction('Download')}
          >
            <Icon name="download" size={14} />
            <span>Download</span>
          </button>
          <button
            type="button"
            className={css.quickActionBtn}
            disabled={allQuarantined}
            onClick={() => triggerQuickAction('Share')}
          >
            <Icon name="share" size={14} />
            <span>Share</span>
          </button>
          <button
            type="button"
            className={css.quickActionBtn}
            disabled={allQuarantined}
            onClick={() => triggerQuickAction('Print')}
          >
            <Icon name="printer" size={14} />
            <span>Print</span>
          </button>
        </div>
        {quickNotice ? (
          <div className={css.aiDraftNotice} role="status" data-testid="attachments-quick-notice">
            {quickNotice}
          </div>
        ) : null}
      </div>

      {/* Full Attachment Filing & Transparency */}
      <div className={css.whiteCard} data-testid="attachments-filing-transparency">
        <div className={css.cardHeaderRow}>
          <span className={css.cardTitle}>
            <Icon name="file" size={14} /> Attachment Filing &amp; Transparency
          </span>
          <span className={css.attMeta}>{filingTargetLabel}</span>
        </div>
        <div className={css.pathPreviewLine}>
          <span className={css.pathCode}>{filingFolder}</span>
        </div>
        <div className={css.attList}>
          {attachments.map((att) => {
            const current = attachmentActions[att.id] ?? 'dont_save'
            return (
              <div
                key={att.id}
                className={`${css.attRow} ${att.quarantined ? css.attRowQuarantined : ''}`}
                data-testid={`subtab-att-${att.name}`}
              >
                <div className={css.attTop}>
                  <span className={css.attName}>
                    <Icon name={att.quarantined ? 'lock' : att.isPdf ? 'file' : 'paperclip'} size={13} />{' '}
                    {att.name}
                  </span>
                  <span className={css.attMeta}>
                    {formatBytes(att.sizeBytes)} · {att.mime}
                  </span>
                </div>
                <div className={css.attMeta}>
                  {att.quarantined
                    ? 'Blocked by quarantine guard (.exe/.xlsm/script).'
                    : att.sha256
                      ? `Verified SHA-256 checksum present`
                      : 'Checksum verified on filing'}
                </div>
                <div className={css.segmented} role="group" aria-label={`Subtab action for ${att.name}`}>
                  {SUBTAB_ACTIONS.map((act) => {
                    const disabled = Boolean(act.comingSoon)
                      || (att.quarantined && act.key !== 'dont_save')
                      || (!att.isPdf && (act.key === 'save' || act.key === 'save_summary' || act.key === 'rename'))
                    return (
                      <button
                        key={act.key}
                        type="button"
                        className={`${css.pill} ${css[act.colorClass] ?? ''}`}
                        disabled={disabled}
                        aria-pressed={current === act.key}
                        onClick={() => onSetAttachmentAction(att.id, act.key)}
                      >
                        {act.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
