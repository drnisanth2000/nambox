import type { MixedSenderGuardResult } from '../../api/guards'

export interface MixedSenderBadgeProps {
  result: MixedSenderGuardResult
}

/**
 * V2-30: Compound (sender, sub-intent) Mixed-Sender Guard warning badge.
 * Shows trusted-sender protection status, threshold (≥95%), any transactional anchors
 * blocking Bin routing, and the invariant that trusted senders are never routed to Spam.
 */
export function MixedSenderBadge({ result }: MixedSenderBadgeProps) {
  if (!result.is_trusted_sender || result.warning_level === 'none') return null

  const cardClass =
    result.warning_level === 'danger'
      ? 'nb-guard-card nb-guard-card--danger'
      : result.warning_level === 'warn'
        ? 'nb-guard-card nb-guard-card--warn'
        : 'nb-guard-card nb-guard-card--info'

  const pillClass =
    result.warning_level === 'danger'
      ? 'nb-guard-pill nb-guard-pill--danger'
      : result.warning_level === 'warn'
        ? 'nb-guard-pill nb-guard-pill--warn'
        : 'nb-guard-pill'

  const confidencePct = Math.round(result.confidence * 100)
  const thresholdPct = Math.round(result.threshold_required * 100)

  return (
    <section
      className={cardClass}
      data-testid="mixed-sender-badge"
      data-warning-level={result.warning_level}
      aria-label="Trusted sender protection"
    >
      <div className="nb-guard-header">
        <div className="nb-guard-title-row">
          <h3 className="nb-guard-title">
            {result.warning_title ?? 'Trusted sender protection active'}
          </h3>
          <span className={pillClass} data-testid="mixed-sender-subintent-pill">
            Trusted · {result.sub_intent}
          </span>
          {result.spam_blocked && (
            <span className="nb-guard-pill nb-guard-pill--danger" data-testid="mixed-sender-spam-blocked">
              Spam blocked → {result.effective_disposition === 'bin' ? 'Bin only' : 'Kept in Inbox'}
            </span>
          )}
        </div>
      </div>

      {result.warning_detail && (
        <p className="nb-guard-desc">{result.warning_detail}</p>
      )}

      {result.transactional_anchors.length > 0 && (
        <div className="nb-guard-anchors" data-testid="mixed-sender-anchors">
          {result.transactional_anchors.map((anchor) => (
            <span key={anchor.kind} className="nb-guard-anchor-chip">
              Anchor: {anchor.label}
            </span>
          ))}
        </div>
      )}

      <div className="nb-guard-meta">
        <span>Sender: {result.sender_domain || result.sender}</span>
        <span>
          Confidence: {confidencePct}% (requires ≥{thresholdPct}% + zero anchors for Bin)
        </span>
        <span>Action: {result.effective_disposition}</span>
      </div>
    </section>
  )
}
