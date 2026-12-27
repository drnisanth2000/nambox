// R9: Notion-style inline chip input — type word + Enter or comma (,) to create a chip,
// Backspace removes the last chip, click × to remove any chip.
import { useState, type KeyboardEvent } from 'react'
import css from './TagChipInput.module.css'

export interface TagChipInputProps {
  values: readonly string[]
  onChange: (next: string[]) => void
  suggestions?: readonly string[]
  placeholder?: string
  ariaLabel?: string
  disabled?: boolean
}

export function TagChipInput({
  values,
  onChange,
  suggestions = [],
  placeholder = 'Type and press Enter or ,',
  ariaLabel = 'Add tags',
  disabled = false,
}: TagChipInputProps) {
  const [draft, setDraft] = useState('')

  const commit = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 50)
    if (parts.length === 0) return
    const existingLower = new Set(values.map((v) => v.toLowerCase()))
    const added: string[] = []
    for (const part of parts) {
      const lower = part.toLowerCase()
      if (!existingLower.has(lower)) {
        existingLower.add(lower)
        added.push(part)
      }
    }
    if (added.length > 0) {
      onChange([...values, ...added])
    }
    setDraft('')
  }

  const removeAt = (index: number) => {
    if (disabled) return
    onChange(values.filter((_, i) => i !== index))
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (e.key === 'Enter' || e.key === ',') {
      if (draft.trim()) {
        e.preventDefault()
        commit(draft)
      } else if (e.key === ',') {
        e.preventDefault()
      }
      return
    }
    if (e.key === 'Backspace' && draft === '' && values.length > 0) {
      e.preventDefault()
      onChange(values.slice(0, -1))
    }
  }

  const availableSuggestions = suggestions.filter(
    (s) => !values.some((v) => v.toLowerCase() === s.toLowerCase()),
  )

  return (
    <div className={css.wrap}>
      <div className={css.box}>
        {values.map((val, idx) => (
          <span key={`${val}-${idx}`} className={css.chip}>
            <span>{val}</span>
            {!disabled && (
              <button
                type="button"
                className={css.remove}
                aria-label={`Remove ${val}`}
                onClick={() => removeAt(idx)}
              >
                ×
              </button>
            )}
          </span>
        ))}
        <input
          type="text"
          className={css.input}
          value={draft}
          disabled={disabled}
          aria-label={ariaLabel}
          placeholder={values.length === 0 ? placeholder : 'Add…'}
          onChange={(e) => {
            const next = e.target.value
            if (next.includes(',')) {
              commit(next)
            } else {
              setDraft(next)
            }
          }}
          onKeyDown={onKeyDown}
          onBlur={() => {
            if (draft.trim()) commit(draft)
          }}
        />
      </div>
      {availableSuggestions.length > 0 && !disabled && (
        <div className={css.suggestions}>
          {availableSuggestions.slice(0, 8).map((s) => (
            <button
              key={s}
              type="button"
              className={css.suggestionBtn}
              onClick={() => commit(s)}
            >
              + {s}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
