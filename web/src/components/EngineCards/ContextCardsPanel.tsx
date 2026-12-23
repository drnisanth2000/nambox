// V2-16, V2-38: Workspace Context Cards editor with owner-locked Pinned Facts
// and inline error alerts when strict C3 PII check blocks a save (422 context_card_pii_blocked).
import { useEffect, useRef, useState } from 'react'
import {
  ContextCardPiiBlockedError,
  type SaveContextCardRequest,
  type WorkspaceContextCard,
} from '../../api/router'
import './EngineCards.css'

function countWords(text: string): number {
  const t = text.trim()
  return t ? t.split(/\s+/).filter(Boolean).length : 0
}

export interface ContextCardsPanelProps {
  cards: WorkspaceContextCard[]
  onSave: (input: SaveContextCardRequest) => Promise<WorkspaceContextCard>
}

export function ContextCardsPanel({ cards, onSave }: ContextCardsPanelProps) {
  const initial = cards[0]
  const [selectedKey, setSelectedKey] = useState(initial?.workspace_key ?? 'company')
  const [workspaceKey, setWorkspaceKey] = useState(initial?.workspace_key ?? 'company')
  const [title, setTitle] = useState(initial?.title ?? '')
  const [summary, setSummary] = useState(initial?.summary ?? '')
  const [pinnedFacts, setPinnedFacts] = useState<string[]>(initial?.pinned_facts ?? [])
  const [newFact, setNewFact] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorAlert, setErrorAlert] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const draftRevRef = useRef(0)

  const words = countWords(summary)

  // Hydrate asynchronously loaded cards into form state unless the user has started editing.
  useEffect(() => {
    if (dirty || cards.length === 0) return
    const target = cards.find((c) => c.workspace_key === selectedKey) ?? cards[0]
    if (!target) return
    setSelectedKey(target.workspace_key)
    setWorkspaceKey(target.workspace_key)
    setTitle(target.title)
    setSummary(target.summary)
    setPinnedFacts(target.pinned_facts)
  }, [cards, selectedKey, dirty])

  function markDirty() {
    draftRevRef.current += 1
    setDirty(true)
  }

  function loadCard(key: string) {
    draftRevRef.current += 1
    setSelectedKey(key)
    setDirty(false)
    setErrorAlert(null)
    setSavedMsg(null)
    const found = cards.find((c) => c.workspace_key === key)
    if (found) {
      setWorkspaceKey(found.workspace_key)
      setTitle(found.title)
      setSummary(found.summary)
      setPinnedFacts(found.pinned_facts)
    } else {
      setWorkspaceKey(key)
      setTitle('')
      setSummary('')
      setPinnedFacts([])
    }
  }

  function addPinnedFact() {
    const trimmed = newFact.trim()
    if (!trimmed) return
    if (!pinnedFacts.some((f) => f.toLowerCase() === trimmed.toLowerCase())) {
      setPinnedFacts((prev) => [...prev, trimmed])
      markDirty()
    }
    setNewFact('')
  }

  function removePinnedFact(idx: number) {
    setPinnedFacts((prev) => prev.filter((_, i) => i !== idx))
    markDirty()
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    const submitRev = draftRevRef.current
    setSaving(true)
    setErrorAlert(null)
    setSavedMsg(null)
    try {
      const saved = await onSave({
        workspace_key: workspaceKey.trim().toLowerCase(),
        title: title.trim(),
        summary: summary.trim(),
        pinned_facts: pinnedFacts,
      })
      if (draftRevRef.current === submitRev) {
        setSelectedKey(saved.workspace_key)
        setDirty(false)
      }
      setSavedMsg(`Saved context card for "${saved.workspace_key}".`)
    } catch (err) {
      if (err instanceof ContextCardPiiBlockedError) {
        const categories = err.hits.length > 0 ? err.hits.join(', ') : 'sensitive data'
        setErrorAlert(`Blocked by strict PII check (${categories}). Remove sensitive identifiers before saving.`)
      } else {
        setErrorAlert(err instanceof Error ? err.message : 'Could not save context card.')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="nb6-panel" data-testid="context-cards-panel" aria-label="Workspace Context Cards">
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2 className="nb6-panel-title">Workspace Context Cards</h2>
          <p className="nb6-muted">
            Concise non-identifying summary (~200–400 words) plus owner-locked Pinned Facts.
          </p>
        </div>
        {cards.length > 0 ? (
          <select
            className="nb6-select"
            style={{ width: 'auto', minWidth: 150 }}
            aria-label="Select workspace context card"
            value={selectedKey}
            disabled={saving}
            onChange={(e) => loadCard(e.target.value)}
          >
            {cards.map((c) => (
              <option key={c.workspace_key} value={c.workspace_key}>
                {c.workspace_key} — {c.title}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      <form onSubmit={(e) => void handleSave(e)} className="nb6-stack" style={{ gap: 10 }}>
        <div className="nb6-row-inline" style={{ flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 160px' }}>
            <label className="nb6-field-label" htmlFor="nb6-ctx-key">Workspace</label>
            <input
              id="nb6-ctx-key"
              className="nb6-input"
              value={workspaceKey}
              onChange={(e) => { setWorkspaceKey(e.target.value); markDirty() }}
              placeholder="company"
            />
          </div>
          <div style={{ flex: '2 1 220px' }}>
            <label className="nb6-field-label" htmlFor="nb6-ctx-title">Title</label>
            <input
              id="nb6-ctx-title"
              className="nb6-input"
              value={title}
              onChange={(e) => { setTitle(e.target.value); markDirty() }}
              placeholder="Company operations"
            />
          </div>
        </div>

        <div>
          <label className="nb6-field-label" htmlFor="nb6-ctx-summary">
            <span>Summary</span>
            <span className="nb6-mono nb6-muted">{words} words (target 200–400)</span>
          </label>
          <textarea
            id="nb6-ctx-summary"
            className="nb6-textarea"
            value={summary}
            onChange={(e) => { setSummary(e.target.value); markDirty() }}
            placeholder="Describe recurring mail categories and routing norms without names, IDs, or addresses..."
          />
        </div>

        <div>
          <div className="nb6-field-label">
            <span>Owner-locked Pinned Facts</span>
            <span className="nb6-muted">Protected from AI overwrites</span>
          </div>
          <div className="nb6-facts-list" style={{ marginBottom: 8 }}>
            {pinnedFacts.length === 0 ? (
              <span className="nb6-muted">No pinned facts yet.</span>
            ) : (
              pinnedFacts.map((fact, idx) => (
                <span key={`${fact}-${idx}`} className="nb6-fact-chip">
                  <span>{fact}</span>
                  <button
                    type="button"
                    className="nb6-fact-remove"
                    aria-label={`Remove pinned fact ${fact}`}
                    onClick={() => removePinnedFact(idx)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="nb6-row-inline">
            <input
              type="text"
              className="nb6-input"
              aria-label="New pinned fact"
              placeholder="Add an owner-locked fact..."
              value={newFact}
              onChange={(e) => setNewFact(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addPinnedFact()
                }
              }}
            />
            <button type="button" className="nb6-btn" onClick={addPinnedFact}>
              Add fact
            </button>
          </div>
        </div>

        {errorAlert ? (
          <div role="alert" className="nb6-alert" data-testid="context-card-error">
            {errorAlert}
          </div>
        ) : null}

        {savedMsg ? (
          <div role="status" className="nb6-success" data-testid="context-card-saved">
            {savedMsg}
          </div>
        ) : null}

        <div>
          <button type="submit" className="nb6-btn nb6-btn-primary" disabled={saving}>
            {saving ? 'Checking & saving…' : 'Save context card'}
          </button>
        </div>
      </form>
    </section>
  )
}
