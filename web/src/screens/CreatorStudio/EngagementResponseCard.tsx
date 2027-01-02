// NamBox Creator Pack (Block 7B) — 3-Box Stacked AI-Assisted Engagement Response Card.
// Enforces hard human-only clinical/legal/press escalation lock ("Auto-DM suppressed").
import { useEffect, useState } from 'react'
import { Icon } from '../../app/icons'
import {
  ENGAGEMENT_INTENT_LABELS,
  ENGAGEMENT_PRIORITY_LABELS,
  isHumanOnlyEscalation,
  type EngagementItem,
} from './types'
import css from './CreatorStudio.module.css'

export interface EngagementResponseCardProps {
  item: EngagementItem
  onApproveSend: (id: string, replyText: string) => void
  onAcknowledgeEscalation: (id: string) => void
}

export function EngagementResponseCard({
  item,
  onApproveSend,
  onAcknowledgeEscalation,
}: EngagementResponseCardProps) {
  const [editing, setEditing] = useState(false)
  const [draftReply, setDraftReply] = useState(item.suggestedReply ?? '')

  useEffect(() => {
    setDraftReply(item.suggestedReply ?? '')
    setEditing(false)
  }, [item.id, item.suggestedReply])

  const isEscalated = isHumanOnlyEscalation(item)
  const isCompleted = item.status !== 'pending'

  return (
    <article
      className={`${css.responseCard} ${isEscalated ? css.responseCardEscalated : ''}`}
      data-testid={`engagement-card-${item.id}`}
      aria-label={`Engagement from ${item.authorHandle}`}
    >
      <div className={css.cardHeader}>
        <div className={css.titleRow}>
          <span className={`${css.pill} ${css.pillBlue}`}>{item.platform}</span>
          <strong style={{ fontSize: 13 }}>{item.authorHandle}</strong>
          <span className={css.muted}>· {item.receivedAgo}</span>
        </div>
        <div className={css.titleRow}>
          <span className={`${css.pill} ${css.pillPurple}`}>Lang: {item.detectedLanguage.toUpperCase()}</span>
          {item.status === 'approved_sent' ? (
            <span className={`${css.pill} ${css.pillGreen}`}>Approved &amp; Queued</span>
          ) : item.status === 'escalated_manual' ? (
            <span className={`${css.pill} ${css.pillAmber}`}>Escalated to Human Desk</span>
          ) : null}
        </div>
      </div>

      {/* Box 1: Incoming message */}
      <div className={css.responseBox}>
        <span className={css.responseBoxLabel}>1. Incoming message</span>
        <p className={css.muted} style={{ color: 'var(--text)' }}>
          {item.incomingMessage}
        </p>
      </div>

      {/* Box 2: AI analysis */}
      <div className={css.responseBox}>
        <span className={css.responseBoxLabel}>2. AI analysis</span>
        <div className={css.actionRow}>
          <span className={`${css.pill} ${isEscalated ? css.pillRed : css.pillBlue}`}>
            Category: {item.category}
          </span>
          <span className={`${css.pill} ${isEscalated ? css.pillRed : css.pillPurple}`}>
            Intent: {ENGAGEMENT_INTENT_LABELS[item.intent]}
          </span>
          <span
            className={`${css.pill} ${
              item.priority === 'urgent_human'
                ? css.pillRed
                : item.priority === 'high'
                  ? css.pillAmber
                  : css.pillGreen
            }`}
          >
            Priority: {ENGAGEMENT_PRIORITY_LABELS[item.priority]}
          </span>
        </div>
        {isEscalated ? (
          <div className={css.escalationBanner} role="alert" data-testid={`escalation-lock-${item.id}`}>
            <Icon name="alert" size={14} />
            <span>
              Auto-DM suppressed — Human-only clinical/legal/press escalation.{' '}
              {item.escalationReason ?? ''}
            </span>
          </div>
        ) : null}
      </div>

      {/* Box 3: AI suggested reply */}
      <div className={css.responseBox}>
        <span className={css.responseBoxLabel}>3. AI suggested reply</span>
        {editing && !isEscalated && !isCompleted ? (
          <textarea
            className={css.replyTextarea}
            aria-label="Edit suggested reply"
            value={draftReply}
            onChange={(e) => setDraftReply(e.target.value)}
          />
        ) : (
          <p className={css.muted} style={{ color: 'var(--text)' }}>
            {draftReply || 'No automated reply suggested.'}
          </p>
        )}

        <div className={css.actionRow} style={{ marginTop: 6 }}>
          {isEscalated ? (
            <>
              <button
                type="button"
                className={css.primaryBtn}
                disabled
                data-testid={`approve-send-${item.id}`}
                title="Auto-send disabled for clinical/legal/press escalations"
              >
                <Icon name="lock" size={13} />
                Approve &amp; Send (Locked)
              </button>
              <button
                type="button"
                className={css.smallBtn}
                disabled={isCompleted}
                data-testid={`ack-escalation-${item.id}`}
                onClick={() => onAcknowledgeEscalation(item.id)}
              >
                <Icon name="shield" size={13} />
                {item.status === 'escalated_manual'
                  ? 'Logged for Manual Human Reply'
                  : 'Acknowledge & Handle Manually'}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={css.primaryBtn}
                disabled={isCompleted || draftReply.trim().length === 0}
                data-testid={`approve-send-${item.id}`}
                onClick={() => {
                  setEditing(false)
                  onApproveSend(item.id, draftReply.trim())
                }}
              >
                <Icon name="check" size={13} />
                Approve &amp; Send
              </button>
              <button
                type="button"
                className={css.smallBtn}
                disabled={isCompleted}
                data-testid={`edit-reply-${item.id}`}
                onClick={() => setEditing((v) => !v)}
              >
                <Icon name="edit" size={13} />
                {editing ? 'Done Editing' : 'Edit Reply'}
              </button>
            </>
          )}
        </div>
      </div>
    </article>
  )
}
