// GB8 (V2-21): Inline Personal UPI Note + Category prompt (e.g. "Snack Corner · ₹250").
// Strictly workspace-isolated to Personal — saves via approval-gated canonical record proposal.
import { useState, type FormEvent } from 'react'
import {
  savePersonalUpiNote,
  UPI_CATEGORIES,
  type UpiCategory,
  type UpiNotePayload,
  type UpiNoteResponse,
} from '../../api/workflows'
import './NewModal.css'

export interface UpiNotePromptProps {
  recordId: string
  baseVersionId: string
  displayLabel: string
  initialCategory?: UpiCategory
  initialNote?: string
  onSave?: (payload: UpiNotePayload) => Promise<UpiNoteResponse>
}

export function UpiNotePrompt({
  recordId,
  baseVersionId,
  displayLabel,
  initialCategory = 'Food & Dining',
  initialNote = '',
  onSave,
}: UpiNotePromptProps) {
  const [note, setNote] = useState<string>(initialNote)
  const [category, setCategory] = useState<UpiCategory>(initialCategory)
  const [saving, setSaving] = useState<boolean>(false)
  const [savedLabel, setSavedLabel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setSavedLabel(null)
    setSaving(true)
    const payload: UpiNotePayload = {
      record_id: recordId,
      base_version_id: baseVersionId,
      workspace: 'Personal',
      note: note.trim(),
      category,
    }
    try {
      const response = onSave
        ? await onSave(payload)
        : await savePersonalUpiNote(payload)
      const proposalHint = response.proposal ? ' (proposal queued)' : ''
      setSavedLabel(
        `Note proposed — awaiting approval: "${category}"${note.trim() ? ` · ${note.trim()}` : ''}${proposalHint}`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not propose Personal UPI note.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="nb-upi-prompt"
      onSubmit={handleSubmit}
      aria-label={`Personal UPI note for ${displayLabel}`}
      data-testid="upi-note-prompt"
    >
      <div className="nb-upi-prompt__header">
        <span className="nb-upi-prompt__title" data-testid="upi-display-label">
          {displayLabel}
        </span>
        <span className="nb-upi-prompt__workspace" data-testid="upi-workspace-badge">
          Personal UPI · Isolated
        </span>
      </div>

      <div className="nb-upi-prompt__controls">
        <div className="nb-field">
          <label htmlFor={`nb-upi-note-${recordId}`}>What was this for?</label>
          <input
            id={`nb-upi-note-${recordId}`}
            type="text"
            placeholder="e.g. Evening tea & snacks"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            data-testid="upi-note-input"
          />
        </div>

        <div className="nb-field">
          <label htmlFor={`nb-upi-cat-${recordId}`}>Category</label>
          <select
            id={`nb-upi-cat-${recordId}`}
            value={category}
            onChange={(e) => setCategory(e.target.value as UpiCategory)}
            data-testid="upi-category-select"
          >
            {UPI_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </div>

        <button type="submit" className="nb-btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save Note'}
        </button>
      </div>

      {error && (
        <div role="alert" className="nb-alert-error" data-testid="upi-note-error">
          {error}
        </div>
      )}
      {savedLabel && (
        <div role="status" className="nb-alert-ok" data-testid="upi-note-status">
          {savedLabel}
        </div>
      )}
    </form>
  )
}
