// V2-04, V2-15, V2-16: 1-line Smart Router status pill + 3 compact auto-collapsing
// engine cards (Option A / Option B / Option C) + 3-way scorecard summary.
import { useEffect, useState } from 'react'
import type { MailChoice } from '../../api/contract'
import type {
  OptionLabel,
  RouterStatusSnapshot,
  ThreeWayEngineKey,
  ThreeWayScorecard,
  ThreeWayStudyCard,
} from '../../api/router'
import './EngineCards.css'

const ENGINE_DISPLAY_NAME: Record<ThreeWayEngineKey, string> = {
  generative_llm: 'Generative LLM',
  decision_model: 'Decision Model',
  local_ml_rules: 'Local ML & Code',
}

const SUBSET_LABELS: ReadonlyArray<[keyof ThreeWayScorecard['eight_subset_matrix'], string]> = [
  ['all_three', 'All 3 matched'],
  ['gen_and_decision', 'Gen + Decision'],
  ['gen_and_ml', 'Gen + ML'],
  ['decision_and_ml', 'Decision + ML'],
  ['only_gen', 'Only Gen'],
  ['only_decision', 'Only Decision'],
  ['only_ml', 'Only ML'],
  ['none', 'None matched'],
]

function formatCost(costMicros: number | null): string {
  if (costMicros === null) return '—'
  if (costMicros === 0) return '$0'
  return `$${(costMicros / 1_000_000).toFixed(4)}`
}

function formatLatency(ms: number | null): string {
  if (ms === null) return '—'
  return `${ms < 1 ? ms.toFixed(2) : Math.round(ms)}ms`
}

function formatMatchRate(rate: number | null): string {
  if (rate === null) return '—'
  return `${Math.round(rate * 100)}%`
}

function matchBadgeLabel(matched: boolean | null): string {
  if (matched === true) return 'Matched'
  if (matched === false) return 'Missed'
  return 'Skipped'
}

export interface EngineCardsProps {
  status: RouterStatusSnapshot | null
  card: ThreeWayStudyCard | null
  scorecard: ThreeWayScorecard | null
  busy?: boolean
  onDecide?: (choice: MailChoice, chosenOption: OptionLabel | 'custom') => void | Promise<void>
}

export function EngineCards({ status, card, scorecard, busy = false, onDecide }: EngineCardsProps) {
  const [expanded, setExpanded] = useState<Record<OptionLabel, boolean>>({
    'Option A': true,
    'Option B': true,
    'Option C': true,
  })
  const [customTags, setCustomTags] = useState('')
  const [customAction, setCustomAction] = useState<MailChoice['action']>('keep')

  // Auto-collapse all 3 cards after decision (keep expanded before decision).
  useEffect(() => {
    if (!card) return
    const nextExpanded = !card.decided
    setExpanded({
      'Option A': nextExpanded,
      'Option B': nextExpanded,
      'Option C': nextExpanded,
    })
  }, [card?.mail_id, card?.decided])

  function toggleCard(label: OptionLabel) {
    setExpanded((prev) => ({ ...prev, [label]: !prev[label] }))
  }

  function handleCustomSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!onDecide) return
    const tags = customTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    void onDecide({ tags, action: customAction }, 'custom')
  }

  return (
    <div className="nb6-stack" data-testid="engine-cards-root">
      {/* 1-line Smart Router status pill */}
      {status ? (
        <div className="nb6-status-pill" data-testid="router-status-pill" aria-label="Smart Router status">
          {status.zdr_enforced && status.pinned_decision_model !== 'decision/unconfigured' ? (
            <span className="nb6-pill-badge nb6-pill-zdr" data-testid="router-zdr-badge">ZDR pinned</span>
          ) : (
            <span className="nb6-pill-badge nb6-match-null" data-testid="router-zdr-badge">ZDR unconfigured</span>
          )}
          <span className="nb6-pill-badge nb6-pill-shadow">
            {status.shadow_mode ? 'Shadow mode' : 'Live routing'}
          </span>
          <span className="nb6-mono" data-testid="router-pinned-model">
            {status.pinned_decision_model}
          </span>
          <span>
            ML threshold: <strong className="nb6-mono">{status.ml_threshold.toFixed(2)}</strong>
          </span>
          <span>
            DM threshold: <strong className="nb6-mono">{status.dm_threshold.toFixed(2)}</strong>
          </span>
          {status.drift_alert ? (
            <span className="nb6-pill-badge nb6-pill-drift">Drift tightened</span>
          ) : null}
        </div>
      ) : null}

      {/* 3 compact auto-collapsing engine cards */}
      {card && card.in_study ? (
        <section aria-label="3-way blinded engine proposals">
          {card.blind_all && !card.decided ? (
            <div className="nb6-blind-banner" data-testid="blind-all-banner">
              <strong>Blind check (1 in 10):</strong> All 3 proposals are hidden until you submit your own choice.
            </div>
          ) : card.options ? (
            <div className="nb6-cards-grid">
              {card.options.map((opt) => {
                const isOpen = expanded[opt.label]
                const engineTitle = card.decided && opt.engine ? ENGINE_DISPLAY_NAME[opt.engine] : null
                return (
                  <article
                    key={opt.label}
                    className={`nb6-engine-card ${isOpen ? '' : 'is-collapsed'}`}
                    data-testid={`engine-card-${opt.label.toLowerCase().replace(/\s+/g, '-')}`}
                    data-collapsed={isOpen ? 'false' : 'true'}
                  >
                    <button
                      type="button"
                      className="nb6-card-header"
                      aria-expanded={isOpen}
                      onClick={() => toggleCard(opt.label)}
                    >
                      <span className="nb6-card-title-group">
                        <span>{opt.label}</span>
                        {engineTitle ? (
                          <span className="nb6-pill-badge nb6-pill-shadow" data-testid={`engine-identity-${opt.label}`}>
                            {engineTitle}
                          </span>
                        ) : null}
                        {card.decided ? (
                          <span
                            className={`nb6-match-badge ${
                              opt.matched === true
                                ? 'nb6-match-true'
                                : opt.matched === false
                                  ? 'nb6-match-false'
                                  : 'nb6-match-null'
                            }`}
                          >
                            {matchBadgeLabel(opt.matched)}
                          </span>
                        ) : null}
                      </span>
                      <span className="nb6-card-meta">
                        {card.decided ? (
                          <>
                            <span className="nb6-mono">{formatLatency(opt.latency_ms)}</span>
                            <span className="nb6-mono">{formatCost(opt.cost_micros)}</span>
                          </>
                        ) : null}
                        <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      </span>
                    </button>

                    {isOpen ? (
                      <div className="nb6-card-body">
                        {opt.status !== 'completed' || !opt.choice ? (
                          <p className="nb6-muted">
                            {card.decided
                              ? `Skipped (${opt.status.replace('_', ' ')}) — recorded as null (not coerced to missed).`
                              : 'Unavailable'}
                          </p>
                        ) : (
                          <>
                            <div className="nb6-tags">
                              {opt.choice.tags.length > 0
                                ? opt.choice.tags.map((t) => (
                                    <span key={t} className="nb6-tag">{t}</span>
                                  ))
                                : <span className="nb6-muted">No tags</span>}
                            </div>
                            <div>
                              Action: <strong>{opt.choice.action ?? 'none'}</strong>
                            </div>
                            {!card.decided && onDecide ? (
                              <button
                                type="button"
                                className="nb6-btn nb6-btn-primary"
                                disabled={busy}
                                onClick={() => void onDecide(opt.choice!, opt.label)}
                              >
                                Choose {opt.label}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          ) : null}

          {!card.decided && onDecide ? (
            <form className="nb6-own-form" onSubmit={handleCustomSubmit} aria-label="Custom study choice" style={{ marginTop: 12 }}>
              <input
                type="text"
                className="nb6-input"
                style={{ flex: '1 1 180px', width: 'auto' }}
                placeholder="Custom tags (comma-separated)"
                aria-label="Custom tags"
                value={customTags}
                onChange={(e) => setCustomTags(e.target.value)}
              />
              <select
                className="nb6-select"
                style={{ flex: '0 0 120px', width: 'auto' }}
                aria-label="Custom action"
                value={customAction ?? ''}
                onChange={(e) => setCustomAction((e.target.value || null) as MailChoice['action'])}
              >
                <option value="">none</option>
                <option value="keep">keep</option>
                <option value="archive">archive</option>
                <option value="reply">reply</option>
                <option value="trash">trash</option>
              </select>
              <button type="submit" className="nb6-btn nb6-btn-primary" disabled={busy}>
                Save my choice
              </button>
            </form>
          ) : null}
        </section>
      ) : null}

      {/* 3-way scorecard summary */}
      {scorecard ? (
        <section className="nb6-panel" data-testid="study-scorecard" aria-label="3-way study scorecard">
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <h2 className="nb6-panel-title">3-Way Study Scorecard</h2>
            <span className="nb6-mono nb6-muted">
              Cost: {formatCost(scorecard.total_cost_micros)} · Deviations: {scorecard.protocol_deviation_count}
            </span>
          </div>

          <p className="nb6-muted" data-testid="scorecard-denominator-note">
            {scorecard.denominator_note}
          </p>

          <div className="nb6-table-wrap">
            <table className="nb6-table">
              <thead>
                <tr>
                  <th>Engine</th>
                  <th>Matched</th>
                  <th>Missed</th>
                  <th>Skipped (null)</th>
                  <th>Match rate</th>
                  <th>Median latency</th>
                  <th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {(['generative_llm', 'decision_model', 'local_ml_rules'] as const).map((key) => {
                  const row = scorecard.per_engine[key]
                  return (
                    <tr key={key} data-testid={`scorecard-row-${key}`}>
                      <td>{ENGINE_DISPLAY_NAME[key]}</td>
                      <td className="nb6-mono">{row.matched}</td>
                      <td className="nb6-mono">{row.missed}</td>
                      <td className="nb6-mono">{row.skipped}</td>
                      <td className="nb6-mono">{formatMatchRate(row.match_rate)}</td>
                      <td className="nb6-mono">{formatLatency(row.median_latency_ms)}</td>
                      <td className="nb6-mono">{formatCost(row.total_cost_micros)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div>
            <p className="nb6-muted" style={{ marginBottom: 6 }}>
              Complete 8-subset outcome matrix (denominator: <strong className="nb6-mono">{scorecard.complete_denominator}</strong>)
            </p>
            <div className="nb6-subset-grid">
              {SUBSET_LABELS.map(([key, label]) => (
                <div key={key} className="nb6-subset-cell">
                  <span>{label}</span>
                  <strong>{scorecard.eight_subset_matrix[key]}</strong>
                </div>
              ))}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  )
}
