import { useState } from 'react'
import type { SpamRescueCandidate, SpamRescueScanResult } from '../../api/guards'

export interface SpamRescuePillProps {
  scan: SpamRescueScanResult
  busyCandidateId?: string | null
  onProposeRescue?: (candidate: SpamRescueCandidate) => void | Promise<void>
  onDismissCandidate?: (candidateId: string) => void | Promise<void>
  onDismissPill?: () => void
  defaultExpanded?: boolean
}

/**
 * V2-31: Quiet dismissible [Gmail]/Spam Rescue Watchdog pill.
 * - Shows verified rescue candidates with an owner-approval `Propose rescue` button (`mail.unspam`).
 * - Flags spoofed bank/trusted emails RED with rescue permanently blocked (no rescue button).
 * - Confirms read-only EXAMINE scan with remote tracking images blocked.
 */
export function SpamRescuePill({
  scan,
  busyCandidateId = null,
  onProposeRescue,
  onDismissCandidate,
  onDismissPill,
  defaultExpanded = false,
}: SpamRescuePillProps) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [pillDismissed, setPillDismissed] = useState(false)

  const visibleCandidates = scan.candidates.filter((c) => !c.dismissed)
  if (pillDismissed || visibleCandidates.length === 0) return null

  const rescueCount = visibleCandidates.filter((c) => c.rescue_recommended && !c.rescue_blocked).length
  const spoofedCount = visibleCandidates.filter((c) => c.spoof_status === 'spoofed').length

  return (
    <section
      className="nb-spam-pill-wrap"
      data-testid="spam-rescue-pill"
      aria-label="Spam Rescue Watchdog"
    >
      <div className="nb-spam-pill-bar">
        <div className="nb-spam-pill-summary">
          <span className="nb-guard-pill">Spam Watchdog · Read-only</span>
          <span>
            {rescueCount > 0
              ? `${rescueCount} possible rescue${rescueCount === 1 ? '' : 's'} in Spam`
              : 'Spam scan alert'}
            {spoofedCount > 0
              ? ` · ${spoofedCount} spoofed sender${spoofedCount === 1 ? '' : 's'} blocked`
              : ''}
          </span>
          {scan.remote_images_blocked > 0 && (
            <span className="nb-guard-pill nb-guard-pill--ok">
              {scan.remote_images_blocked} tracker{scan.remote_images_blocked === 1 ? '' : 's'} blocked
            </span>
          )}
        </div>

        <div className="nb-spam-pill-actions">
          <button
            type="button"
            className="nb-spam-pill-btn"
            data-testid="spam-rescue-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Hide' : 'Review'}
          </button>
          <button
            type="button"
            className="nb-spam-pill-btn nb-spam-pill-btn--ghost"
            data-testid="spam-rescue-dismiss-pill"
            aria-label="Dismiss Spam Rescue pill"
            onClick={() => {
              setPillDismissed(true)
              onDismissPill?.()
            }}
          >
            Dismiss
          </button>
        </div>
      </div>

      {expanded && (
        <div className="nb-spam-drawer" data-testid="spam-rescue-drawer">
          {visibleCandidates.map((candidate) => {
            const isSpoofed = candidate.spoof_status === 'spoofed' || candidate.rescue_blocked
            const isBusy = busyCandidateId === candidate.id

            return (
              <article
                key={candidate.id}
                className={`nb-spam-item${isSpoofed ? ' nb-spam-item--spoofed' : ''}`}
                data-testid={`spam-candidate-${candidate.id}`}
                data-spoof-status={candidate.spoof_status}
              >
                <div className="nb-spam-item-head">
                  <div className="nb-spam-item-subject">{candidate.subject}</div>
                  {isSpoofed ? (
                    <span
                      className="nb-guard-pill nb-guard-pill--danger"
                      data-testid={`spam-spoof-badge-${candidate.id}`}
                    >
                      Spoofed sender — Rescue blocked
                    </span>
                  ) : (
                    <span className="nb-guard-pill nb-guard-pill--ok">
                      SPF/DKIM/DMARC verified
                    </span>
                  )}
                </div>

                <div className="nb-spam-item-sender">
                  From: {candidate.sender} · {candidate.received_at.slice(0, 10)}
                </div>

                <p className="nb-guard-desc" style={{ marginTop: 6, marginBottom: 4 }}>
                  {isSpoofed ? (candidate.spoof_reason ?? candidate.rescue_reason) : candidate.rescue_reason}
                </p>

                {candidate.safe_snippet && (
                  <p className="nb-guard-desc" style={{ marginBottom: 4 }}>
                    Preview (text only): {candidate.safe_snippet}
                  </p>
                )}

                <div className="nb-spam-item-auth">
                  <span>SPF: {candidate.auth.spf}</span>
                  <span>DKIM: {candidate.auth.dkim}</span>
                  <span>DMARC: {candidate.auth.dmarc}</span>
                  {candidate.remote_images_blocked > 0 && (
                    <span>Images blocked: {candidate.remote_images_blocked}</span>
                  )}
                </div>

                <div className="nb-spam-item-footer">
                  {isSpoofed ? (
                    <span
                      className="nb-guard-pill nb-guard-pill--danger"
                      data-testid={`spam-blocked-notice-${candidate.id}`}
                    >
                      Never rescue spoofed bank or trusted mail
                    </span>
                  ) : candidate.proposal_id ? (
                    <span
                      className="nb-guard-pill nb-guard-pill--ok"
                      data-testid={`spam-proposed-badge-${candidate.id}`}
                    >
                      Rescue proposal ready for approval
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      className="nb-spam-pill-btn nb-spam-pill-btn--primary"
                      data-testid={`spam-propose-btn-${candidate.id}`}
                      onClick={() => void onProposeRescue?.(candidate)}
                    >
                      {isBusy ? 'Creating proposal…' : 'Propose rescue to Inbox'}
                    </button>
                  )}

                  {onDismissCandidate && (
                    <button
                      type="button"
                      className="nb-spam-pill-btn nb-spam-pill-btn--ghost"
                      data-testid={`spam-dismiss-candidate-${candidate.id}`}
                      onClick={() => void onDismissCandidate(candidate.id)}
                    >
                      Ignore
                    </button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
