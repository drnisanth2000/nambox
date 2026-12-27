// R20 & Round-2 UI Cleanup: Attachments sub-tab matching frozen nambox_attachments_tab_ui mockup 1:1.
// Top 2-column grid: Key Points (+ confidence pill) | Quick Actions (2x2 View, Download, Share, Print).
// Main white card: Attachment Filing & Transparency with red PDF badge, inline local-only Password eye,
// path strip with [Edit path] button right beside it, Google Drive | Local Drive | Both toggles,
// colored action buttons, security note, and embedded LLM Transparency Accordion.
import { useState, type ReactNode } from 'react'
import type { FilingTarget } from '../../api/contract'
import { Icon } from '../../app/icons'
import { formatBytes, type AttachmentAction, type MailAttachmentItem } from './types'
import css from './ProposalCommandCenter.module.css'

export interface AttachmentsSubTabProps {
  attachments: readonly MailAttachmentItem[]
  masked: boolean
  filingFolder: string
  filingTarget: FilingTarget
  filingTargetLabel: string
  confidenceLabel?: string | null
  isHighConfidence?: boolean
  keyPoints: readonly string[]
  attachmentActions: Record<string, AttachmentAction>
  attachmentRenames: Record<string, string>
  hasPasswordPdf: boolean
  localPdfPassword: string
  showPdfPassword: boolean
  editPathOpen: boolean
  onToggleEditPath: () => void
  onChangeLocalPdfPassword: (v: string) => void
  onToggleShowPdfPassword: () => void
  onSetFilingTarget: (target: FilingTarget) => void
  onSetAttachmentAction: (attId: string, action: AttachmentAction) => void
  onSetAttachmentRename: (attId: string, nextName: string) => void
  filingPickerNode?: ReactNode
  transparencyNode?: ReactNode
}

const SUBTAB_ACTIONS: ReadonlyArray<{ key: AttachmentAction; label: string; colorClass: string; comingSoon?: boolean }> = [
  { key: 'save', label: 'Save', colorClass: 'pillSolidBlue' },
  { key: 'save_summary', label: 'Save + Summary', colorClass: 'pillSolidTeal' },
  { key: 'digest', label: 'Digest', colorClass: 'pillNeutral', comingSoon: true },
  { key: 'dont_save', label: "Don't save", colorClass: 'pillNeutral' },
  { key: 'rename', label: 'Rename', colorClass: 'pillAmber' },
]

export function AttachmentsSubTab({
  attachments,
  masked,
  filingFolder,
  filingTarget,
  filingTargetLabel,
  confidenceLabel,
  isHighConfidence = true,
  keyPoints,
  attachmentActions,
  attachmentRenames,
  hasPasswordPdf,
  localPdfPassword,
  showPdfPassword,
  editPathOpen,
  onToggleEditPath,
  onChangeLocalPdfPassword,
  onToggleShowPdfPassword,
  onSetFilingTarget,
  onSetAttachmentAction,
  onSetAttachmentRename,
  filingPickerNode,
  transparencyNode,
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
  const primaryAtt = safeAttachments[0] ?? attachments[0]!
  const primaryAction = attachmentActions[primaryAtt.id] ?? 'dont_save'

  function triggerQuickAction(action: 'View' | 'Download' | 'Share' | 'Print') {
    if (allQuarantined) {
      setQuickNotice('Quarantined attachments cannot be opened, downloaded, shared, or printed.')
      return
    }
    if (action === 'Print') {
      setQuickNotice(`Prepared ${safeAttachments.length} attachment summary for printing.`)
      return
    }
    setQuickNotice(`${action} queued locally for ${primaryAtt.name} — nothing leaves without your approval.`)
  }

  return (
    <div className={css.subTabStack} data-testid="attachments-subtab">
      {/* Top 2-column grid matching frozen mockup: Key Points | Quick Actions */}
      <div className={css.attachmentsTopGrid}>
        <div className={css.whiteCard} data-testid="attachments-key-points">
          <div className={css.cardHeaderRow}>
            <span className={css.cardTitle}>Key Points</span>
            {confidenceLabel ? (
              <span className={`${css.confidenceBadge} ${isHighConfidence ? '' : css.confidenceReview}`}>
                {confidenceLabel}
              </span>
            ) : null}
          </div>
          <ul className={css.keyPointsChecklist}>
            {keyPoints.map((pt, idx) => (
              <li key={idx} className={css.keyPointItem}>
                <span className={css.keyPointCheck} aria-hidden="true">
                  <Icon name="check" size={12} strokeWidth={2.4} />
                </span>
                <span>{pt}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className={css.whiteCard} data-testid="attachments-quick-actions">
          <div className={css.cardHeaderRow}>
            <span className={css.cardTitle}>Quick Actions</span>
          </div>
          <div className={css.quickActionsGrid2x2}>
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
      </div>

      {/* Main White Card: Attachment Filing & Transparency */}
      <div className={css.whiteCard} data-testid="attachments-filing-transparency">
        <div className={css.cardHeaderRow}>
          <span className={css.cardTitle}>Attachment Filing &amp; Transparency</span>
        </div>

        {/* Primary Attachment Header + inline local-only Password eye */}
        <div className={css.attFileHeaderRow}>
          <div className={css.attFileIdentity}>
            <span className={`${css.fileTypeBadge} ${primaryAtt.quarantined ? css.fileTypeQuarantine : primaryAtt.isPdf ? css.fileTypePdf : css.fileTypeDoc}`}>
              {primaryAtt.quarantined ? 'LOCK' : primaryAtt.isPdf ? 'PDF' : 'DOC'}
            </span>
            <span className={css.attName}>{primaryAtt.name}</span>
            <span className={css.attMeta}>· {formatBytes(primaryAtt.sizeBytes)}</span>
          </div>
          {hasPasswordPdf ? (
            <div className={css.inlinePasswordGroup}>
              <span className={css.attMeta}>Password</span>
              <div className={css.inlinePasswordInputWrap}>
                <input
                  type={showPdfPassword ? 'text' : 'password'}
                  className={css.inlinePasswordInput}
                  aria-label="Local PDF password"
                  placeholder="••••••••"
                  autoComplete="off"
                  value={localPdfPassword}
                  onChange={(e) => onChangeLocalPdfPassword(e.target.value)}
                />
                <button
                  type="button"
                  className={css.iconGhostBtn}
                  aria-label={showPdfPassword ? 'Hide password' : 'Show password'}
                  onClick={onToggleShowPdfPassword}
                >
                  <Icon name={showPdfPassword ? 'eyeOff' : 'eye'} size={13} />
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Path preview strip with [Edit path] button RIGHT BESIDE it */}
        <div className={css.pathPreviewLine}>
          <span className={css.pathCode}>
            {filingTargetLabel} · {filingFolder}
          </span>
          <button
            type="button"
            className={css.editPathBtn}
            onClick={onToggleEditPath}
          >
            {editPathOpen ? 'Hide editor' : 'Edit path'}
          </button>
        </div>

        {/* Destination pills (Google Drive | Local Drive | Both) + Colored Action Buttons */}
        <div className={css.attControlsBar}>
          <div className={css.destPillsGroup} role="group" aria-label="Attachment filing destinations">
            <button
              type="button"
              className={`${css.destPill} ${css.destPillGreen} ${filingTarget === 'gdrive' || filingTarget === 'both' ? css.destPillSelected : ''}`}
              disabled={hasPasswordPdf}
              aria-pressed={filingTarget === 'gdrive'}
              onClick={() => onSetFilingTarget('gdrive')}
            >
              <Icon name="check" size={12} strokeWidth={2.5} />
              <span>Google Drive</span>
            </button>
            <button
              type="button"
              className={`${css.destPill} ${css.destPillBlue} ${filingTarget === 'mac' || filingTarget === 'both' ? css.destPillSelected : ''}`}
              aria-pressed={filingTarget === 'mac'}
              onClick={() => onSetFilingTarget('mac')}
            >
              <Icon name="check" size={12} strokeWidth={2.5} />
              <span>Local Drive</span>
            </button>
            <button
              type="button"
              className={`${css.destPill} ${css.destPillNeutral} ${filingTarget === 'both' ? css.destPillSelected : ''}`}
              aria-pressed={filingTarget === 'both'}
              onClick={() => onSetFilingTarget('both')}
            >
              <span>Both</span>
            </button>
          </div>

          <div className={css.segmented} role="group" aria-label={`Subtab action for ${primaryAtt.name}`}>
            {SUBTAB_ACTIONS.map((act) => {
              const disabled = Boolean(act.comingSoon)
                || (primaryAtt.quarantined && act.key !== 'dont_save')
                || (!primaryAtt.isPdf && (act.key === 'save' || act.key === 'save_summary' || act.key === 'rename'))
              return (
                <button
                  key={act.key}
                  type="button"
                  className={`${css.pill} ${css[act.colorClass] ?? ''}`}
                  disabled={disabled}
                  aria-pressed={primaryAction === act.key}
                  onClick={() => onSetAttachmentAction(primaryAtt.id, act.key)}
                >
                  {act.label}
                </button>
              )
            })}
          </div>
        </div>

        {primaryAction === 'rename' ? (
          <input
            type="text"
            className={css.input}
            aria-label={`Rename ${primaryAtt.name}`}
            placeholder="YYYY-MM-DD Entity DocType.pdf"
            value={attachmentRenames[primaryAtt.id] ?? primaryAtt.name}
            onChange={(e) => onSetAttachmentRename(primaryAtt.id, e.target.value)}
          />
        ) : null}

        {editPathOpen && filingPickerNode ? (
          <div className={css.subBox}>{filingPickerNode}</div>
        ) : null}

        {/* Additional attachments if >1 */}
        {attachments.length > 1 ? (
          <div className={css.attList}>
            {attachments.filter((a) => a.id !== primaryAtt.id).map((att) => {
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
                      {formatBytes(att.sizeBytes)} · {att.quarantined ? 'Quarantined · Blocked' : att.mime}
                    </span>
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
        ) : null}

        {/* Security Note matching frozen mockup */}
        <div className={css.securityFootnote}>
          <Icon name="shield" size={13} />
          <span>Passwords unlock strictly on your local device (never sent to server). Downloads &amp; Desktop are always blocked.</span>
        </div>

        {/* Embedded LLM Transparency Accordion */}
        {transparencyNode ? (
          <div className={css.subTabTransparencyBox}>{transparencyNode}</div>
        ) : null}
      </div>
    </div>
  )
}
