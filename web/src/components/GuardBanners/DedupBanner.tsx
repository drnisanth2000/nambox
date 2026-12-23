import type { DedupChoiceId, DedupResult } from '../../api/guards'

export interface DedupBannerProps {
  result: DedupResult
  selectedChoice?: DedupChoiceId | null
  busy?: boolean
  onChoose: (choice: DedupChoiceId) => void | Promise<void>
  onOpenOriginal?: (recordId: string) => void
}

function layerLabel(layer: DedupResult['layer']): string {
  switch (layer) {
    case 'l1_exact':
      return 'Exact match'
    case 'l2_tfidf':
      return 'Local similarity'
    case 'l3_decision_model':
      return 'Decision Model check'
    default:
      return 'History check'
  }
}

/**
 * V2-17: 90-day History Dedup & Repeat-Reminder Guard banner.
 * Offers the 3 explicit owner choices (`Delete only — already recorded` /
 * `Update existing record & delete` / `Not a duplicate`) and a direct link
 * to inspect the original recorded mail. Never auto-deletes.
 */
export function DedupBanner({
  result,
  selectedChoice = null,
  busy = false,
  onChoose,
  onOpenOriginal,
}: DedupBannerProps) {
  if (!result.is_duplicate) return null

  const pct = Math.round(result.confidence * 100)

  return (
    <section
      className="nb-guard-card nb-guard-card--dedup"
      data-testid="dedup-guard-banner"
      aria-label="Possible duplicate detected"
    >
      <div className="nb-guard-header">
        <div className="nb-guard-title-row">
          <h3 className="nb-guard-title">Possible duplicate in 90-day history</h3>
          <span className="nb-guard-pill" data-testid="dedup-layer-pill">
            {layerLabel(result.layer)} · {pct}%
          </span>
          {result.matched_period && (
            <span className="nb-guard-pill" data-testid="dedup-period-pill">
              Period {result.matched_period}
            </span>
          )}
        </div>
      </div>

      <p className="nb-guard-desc">{result.reason}</p>

      {result.matched_record_id && (
        <div className="nb-guard-link-row">
          <span>Original record:</span>
          <button
            type="button"
            className="nb-guard-link-btn"
            data-testid="dedup-original-link"
            onClick={() => onOpenOriginal?.(result.matched_record_id!)}
          >
            {result.matched_subject || 'Open original record'}
          </button>
          {result.matched_occurred_at && (
            <span>({result.matched_occurred_at.slice(0, 10)})</span>
          )}
        </div>
      )}

      <div className="nb-guard-choices" role="group" aria-label="Duplicate handling choices">
        {result.choices.map((choice) => {
          const active = selectedChoice === choice.id
          return (
            <button
              key={choice.id}
              type="button"
              disabled={busy}
              aria-pressed={active}
              data-testid={`dedup-choice-${choice.id}`}
              className={`nb-guard-choice-btn${active ? ' nb-guard-choice-btn--selected' : ''}`}
              title={choice.description}
              onClick={() => void onChoose(choice.id)}
            >
              {choice.label}
            </button>
          )
        })}
      </div>
    </section>
  )
}
