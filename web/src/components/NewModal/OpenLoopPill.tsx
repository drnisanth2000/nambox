// GB8 (V2-19): Domain-verified Action-Link Open Loop pill (`Open Link ↗`, `Waiting for Receipt`).
import type { OpenLoopLinkInfo } from '../../api/workflows'
import './NewModal.css'

export interface OpenLoopPillProps {
  loop: OpenLoopLinkInfo
  onProposeClose?: (recordId: string) => void
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export function OpenLoopPill({ loop, onProposeClose }: OpenLoopPillProps) {
  const safeHref = isSafeHttpsUrl(loop.url) ? loop.url : null

  return (
    <div
      className="nb-open-loop-pill"
      role="group"
      aria-label={`Open loop for ${loop.expected_merchant}`}
      data-testid="open-loop-pill"
    >
      {safeHref ? (
        <a
          className="nb-open-loop-pill__link"
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="open-loop-link"
        >
          {loop.label}
        </a>
      ) : (
        <span className="nb-alert-error">Blocked unsafe link</span>
      )}

      <span className="nb-open-loop-pill__status" data-testid="open-loop-status">
        {loop.waiting_on}
      </span>

      <span className="nb-open-loop-pill__domain" data-testid="open-loop-domain">
        ✓ {loop.domain}
      </span>

      {onProposeClose && (
        <button
          type="button"
          className="nb-btn-secondary"
          onClick={() => onProposeClose(loop.record_id)}
        >
          Propose Closure
        </button>
      )}
    </div>
  )
}
