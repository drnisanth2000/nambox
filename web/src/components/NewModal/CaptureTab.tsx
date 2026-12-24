// GB10 (V2-37): 2-second zero-field Quick Capture UI mounted inside NewModal (`Capture / Note` tab).
// Dispatches `nambox:unauthorized` on 401 via api/capture.ts, preserves unsent draft across tab
// switches, uses a per-intent Idempotency-Key, and reports honest Inbox landing status.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  submitQuickCapture,
  type CapturePayload,
  type CaptureReceipt,
} from '../../api/capture'
import { Link } from '../../app/router'
import './NewModal.css'
import './CaptureTab.css'

export type CaptureWorkspaceOption = string | { key: string; label: string }

export interface CaptureTabProps {
  initialWorkspace?: string
  workspaces?: readonly CaptureWorkspaceOption[]
  onCapture?: (payload: CapturePayload, idempotencyKey?: string) => Promise<CaptureReceipt>
  onCaptured?: (receipt: CaptureReceipt) => void
  onNavigateSettings?: () => void
}

function makeCaptureIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `capture-intent-${crypto.randomUUID()}`
  }
  return `capture-intent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function CaptureTab({
  initialWorkspace = '',
  workspaces = ['Personal', 'Company', 'Clinic'],
  onCapture,
  onCaptured,
  onNavigateSettings,
}: CaptureTabProps) {
  const normalizedWorkspaces = workspaces.map((ws) =>
    typeof ws === 'string' ? { key: ws, label: ws } : { key: ws.key, label: ws.label },
  )
  const [text, setText] = useState('')
  const [showOptions, setShowOptions] = useState(false)
  const [title, setTitle] = useState('')
  const [url, setUrl] = useState('')
  const [workspace, setWorkspace] = useState(initialWorkspace)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<CaptureReceipt | null>(null)

  // Track draft revision so an async response never wipes newer edits (Qodo #06, CR #32).
  const draftRevisionRef = useRef(0)
  const intentKeyRef = useRef<string | null>(null)
  useEffect(() => {
    draftRevisionRef.current += 1
    intentKeyRef.current = null
  }, [text, title, url, workspace])

  const submit = async () => {
    if (submitting) return
    const trimmed = text.trim()
    if (!trimmed) {
      setError('Type or paste a quick note before capturing.')
      return
    }
    if (url.trim()) {
      try {
        const parsed = new URL(url.trim())
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          setError('Optional link must start with http:// or https://.')
          return
        }
      } catch {
        setError('Optional link must be a valid http:// or https:// URL.')
        return
      }
    }

    const submittedRevision = draftRevisionRef.current
    setSubmitting(true)
    setError(null)
    try {
      const payload: CapturePayload = {
        text: trimmed,
        source: 'web_modal',
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(workspace.trim() ? { workspace: workspace.trim() } : {}),
      }
      const key = intentKeyRef.current ?? (intentKeyRef.current = makeCaptureIntentKey())
      const submitter = onCapture ?? submitQuickCapture
      const res = await submitter(payload, key)
      intentKeyRef.current = null
      setReceipt(res)
      if (draftRevisionRef.current === submittedRevision) {
        setText('')
        setTitle('')
        setUrl('')
      }
      onCaptured?.(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not capture note to Inbox.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    void submit()
  }

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitting) {
      e.preventDefault()
      void submit()
    }
  }

  return (
    <form
      className="nb-form nb-capture-form"
      onSubmit={handleSubmit}
      data-testid="capture-tab-form"
      noValidate
    >
      <p className="nb-capture-lead">
        Capture a quick note, link, or follow-up straight to your Inbox.
      </p>

      <div className="nb-field">
        <label className="nb-field__label" htmlFor="nb-capture-text">
          Quick Capture
        </label>
        <textarea
          id="nb-capture-text"
          className="nb-textarea nb-capture-textarea"
          value={text}
          disabled={submitting}
          onChange={(e) => {
            setText(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={handleTextareaKeyDown}
          placeholder="Write a quick note, paste a link, or jot a follow-up…"
          rows={5}
          data-testid="capture-textarea"
        />
      </div>

      <div className="nb-capture-options-bar">
        <button
          type="button"
          className="nb-capture-toggle"
          aria-expanded={showOptions}
          onClick={() => setShowOptions((v) => !v)}
          data-testid="capture-more-options-btn"
        >
          {showOptions ? 'Hide optional fields' : 'More options (title, link, workspace)'}
        </button>
      </div>

      {showOptions && (
        <div className="nb-capture-options" data-testid="capture-options-panel">
          <div className="nb-form-row">
            <div className="nb-field">
              <label className="nb-field__label" htmlFor="nb-capture-title">
                Title (optional)
              </label>
              <input
                id="nb-capture-title"
                className="nb-input"
                type="text"
                value={title}
                disabled={submitting}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Auto-filled from first line"
                data-testid="capture-title-input"
              />
            </div>

            <div className="nb-field">
              <label className="nb-field__label" htmlFor="nb-capture-workspace">
                Workspace (optional)
              </label>
              <select
                id="nb-capture-workspace"
                className="nb-select"
                value={workspace}
                disabled={submitting}
                onChange={(e) => setWorkspace(e.target.value)}
                data-testid="capture-workspace-select"
              >
                <option value="">Triage in Inbox</option>
                {normalizedWorkspaces.map((ws) => (
                  <option key={ws.key} value={ws.key}>
                    {ws.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="nb-field">
            <label className="nb-field__label" htmlFor="nb-capture-url">
              Link (optional)
            </label>
            <input
              id="nb-capture-url"
              className="nb-input"
              type="url"
              value={url}
              disabled={submitting}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://…"
              data-testid="capture-url-input"
            />
          </div>
        </div>
      )}

      {error && (
        <div className="nb-alert-error" role="alert" data-testid="capture-error">
          {error}
        </div>
      )}

      {receipt && (
        <div className="nb-alert-ok" role="status" data-testid="capture-status">
          Captured “{receipt.title}” to Inbox for triage.
        </div>
      )}

      <div className="nb-form-actions">
        <Link
          to="/settings"
          className="nb-capture-settings-link"
          data-testid="capture-shortcut-settings-link"
          onClick={(e) => {
            if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
              onNavigateSettings?.()
            }
          }}
        >
          Set up iPhone Shortcut in Settings
        </Link>
        <button
          type="submit"
          className="nb-btn-primary"
          disabled={submitting || !text.trim()}
          data-testid="capture-submit-btn"
        >
          {submitting ? 'Capturing…' : 'Capture to Inbox'}
        </button>
      </div>
    </form>
  )
}
