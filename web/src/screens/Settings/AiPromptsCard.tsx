// Editable AI Prompts Settings card (System Prompt, Email Triage Prompt, Quick Capture Prompt).
// Server-locked safety & JSON guardrails are always appended server-side and shown as a read-only preview.
// V2-25: deterministic state wipe on 401 / CF Access re-auth.
import { useCallback, useEffect, useRef, useState } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import {
  fetchAiPrompts,
  resetAiPrompts,
  saveAiPrompts,
  type AiPromptsConfig,
  type AiPromptsResponse,
} from '../../api/settings'
import css from './Settings.module.css'

const DEFAULT_MAX_LENGTH = 2000

const EMPTY_PROMPTS: AiPromptsConfig = {
  system_prompt: '',
  email_prompt: '',
  quick_capture_prompt: '',
}

export interface AiPromptsCardProps {
  /** Optional dependency injection for unit tests. */
  loadPrompts?: () => Promise<AiPromptsResponse>
  savePromptsFn?: (input: Partial<AiPromptsConfig>) => Promise<AiPromptsResponse>
  resetPromptsFn?: () => Promise<AiPromptsResponse>
}

export function AiPromptsCard({
  loadPrompts = fetchAiPrompts,
  savePromptsFn = saveAiPrompts,
  resetPromptsFn = resetAiPrompts,
}: AiPromptsCardProps = {}) {
  const [saved, setSaved] = useState<AiPromptsConfig>(EMPTY_PROMPTS)
  const [draft, setDraft] = useState<AiPromptsConfig>(EMPTY_PROMPTS)
  const [lockedGuardrails, setLockedGuardrails] = useState('')
  const [maxLength, setMaxLength] = useState(DEFAULT_MAX_LENGTH)
  const [showGuardrails, setShowGuardrails] = useState(false)

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)

  const authEpochRef = useRef(0)
  const dataGenRef = useRef(0)

  const applyResponse = useCallback((res: Partial<AiPromptsResponse> | null | undefined) => {
    const prompts: AiPromptsConfig = {
      system_prompt: typeof res?.prompts?.system_prompt === 'string' ? res.prompts.system_prompt : '',
      email_prompt: typeof res?.prompts?.email_prompt === 'string' ? res.prompts.email_prompt : '',
      quick_capture_prompt:
        typeof res?.prompts?.quick_capture_prompt === 'string' ? res.prompts.quick_capture_prompt : '',
    }
    setSaved(prompts)
    setDraft(prompts)
    setLockedGuardrails(typeof res?.locked_guardrails === 'string' ? res.locked_guardrails : '')
    setMaxLength(typeof res?.max_length === 'number' && res.max_length > 0 ? res.max_length : DEFAULT_MAX_LENGTH)
  }, [])

  const fetchAll = useCallback(async () => {
    const epoch = authEpochRef.current
    const gen = ++dataGenRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const res = await loadPrompts()
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      applyResponse(res)
    } catch (err) {
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      const msg = err instanceof Error ? err.message : 'Could not load AI prompts.'
      setLoadError(msg)
    } finally {
      if (epoch === authEpochRef.current && gen === dataGenRef.current) {
        setLoading(false)
      }
    }
  }, [applyResponse, loadPrompts])

  useEffect(() => {
    void fetchAll()
  }, [fetchAll])

  // V2-25: Deterministic wipe on 401 / CF Access re-auth.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const wipeState = () => {
      authEpochRef.current += 1
      dataGenRef.current += 1
      setSaved(EMPTY_PROMPTS)
      setDraft(EMPTY_PROMPTS)
      setLockedGuardrails('')
      setShowGuardrails(false)
      setLoading(false)
      setLoadError(null)
      setSaving(false)
      setResetting(false)
      setError(null)
      setStatusMsg(null)
    }
    window.addEventListener('nambox:unauthorized', wipeState)
    window.addEventListener(CF_REAUTH_EVENT, wipeState)
    return () => {
      window.removeEventListener('nambox:unauthorized', wipeState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeState)
    }
  }, [])

  const isDirty =
    draft.system_prompt !== saved.system_prompt
    || draft.email_prompt !== saved.email_prompt
    || draft.quick_capture_prompt !== saved.quick_capture_prompt

  const isOverLimit =
    draft.system_prompt.length > maxLength
    || draft.email_prompt.length > maxLength
    || draft.quick_capture_prompt.length > maxLength

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!isDirty || saving || resetting || isOverLimit) return
    const epoch = authEpochRef.current
    setSaving(true)
    setError(null)
    setStatusMsg(null)
    try {
      const res = await savePromptsFn({
        system_prompt: draft.system_prompt,
        email_prompt: draft.email_prompt,
        quick_capture_prompt: draft.quick_capture_prompt,
      })
      if (epoch !== authEpochRef.current) return
      applyResponse(res)
      setStatusMsg('AI prompts saved.')
    } catch (err) {
      if (epoch !== authEpochRef.current) return
      setError(err instanceof Error ? err.message : 'Could not save AI prompts.')
    } finally {
      if (epoch === authEpochRef.current) {
        setSaving(false)
      }
    }
  }

  async function handleReset() {
    if (saving || resetting) return
    const epoch = authEpochRef.current
    setResetting(true)
    setError(null)
    setStatusMsg(null)
    try {
      const res = await resetPromptsFn()
      if (epoch !== authEpochRef.current) return
      applyResponse(res)
      setStatusMsg('AI prompts reset to defaults.')
    } catch (err) {
      if (epoch !== authEpochRef.current) return
      setError(err instanceof Error ? err.message : 'Could not reset AI prompts.')
    } finally {
      if (epoch === authEpochRef.current) {
        setResetting(false)
      }
    }
  }

  function updateField(field: keyof AiPromptsConfig, value: string) {
    setDraft((prev) => ({ ...prev, [field]: value }))
    setError(null)
    setStatusMsg(null)
  }

  return (
    <section
      className={css.card}
      aria-labelledby="settings-ai-prompts"
      data-testid="settings-ai-prompts-card"
    >
      <div className={css.rowBetween}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ color: 'var(--text-2)', flexShrink: 0 }}
          >
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
          </svg>
          <h2 id="settings-ai-prompts" className={css.cardTitle}>
            AI Prompts
          </h2>
        </div>
        <span className={`${css.badge} ${css.badgeMuted}`}>No PII / PHI</span>
      </div>

      <p className={css.cardLead}>
        Customize how NamBox triages emails and Quick Capture notes. Server-locked safety, Codebook
        preservation, and JSON schema guardrails are always appended automatically. Saved prompts are
        sent to your active AI provider on non-clinical items — never include personal names, patient
        details, or secrets.
      </p>

      {loading ? (
        <p className={css.meta}>Loading AI prompts…</p>
      ) : loadError ? (
        <div>
          <p role="alert" className={css.error}>
            {loadError}
          </p>
          <button
            type="button"
            className={css.button}
            style={{ marginTop: 8 }}
            onClick={() => void fetchAll()}
          >
            Retry
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSave(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className={css.field}>
            <div className={css.rowBetween}>
              <label htmlFor="ai-prompt-system" className={css.fieldLabel}>
                System Prompt
              </label>
              <span
                className={css.meta}
                data-testid="ai-prompt-system-count"
                style={draft.system_prompt.length > maxLength ? { color: 'var(--danger)' } : undefined}
              >
                {draft.system_prompt.length} / {maxLength}
              </span>
            </div>
            <textarea
              id="ai-prompt-system"
              rows={3}
              className={css.input}
              style={{ resize: 'vertical', lineHeight: 1.45 }}
              value={draft.system_prompt}
              disabled={saving || resetting}
              onChange={(e) => updateField('system_prompt', e.target.value)}
            />
          </div>

          <div className={css.field}>
            <div className={css.rowBetween}>
              <label htmlFor="ai-prompt-email" className={css.fieldLabel}>
                Email Triage Prompt
              </label>
              <span
                className={css.meta}
                data-testid="ai-prompt-email-count"
                style={draft.email_prompt.length > maxLength ? { color: 'var(--danger)' } : undefined}
              >
                {draft.email_prompt.length} / {maxLength}
              </span>
            </div>
            <textarea
              id="ai-prompt-email"
              rows={3}
              className={css.input}
              style={{ resize: 'vertical', lineHeight: 1.45 }}
              value={draft.email_prompt}
              disabled={saving || resetting}
              onChange={(e) => updateField('email_prompt', e.target.value)}
            />
          </div>

          <div className={css.field}>
            <div className={css.rowBetween}>
              <label htmlFor="ai-prompt-quick-capture" className={css.fieldLabel}>
                Quick Capture Prompt
              </label>
              <span
                className={css.meta}
                data-testid="ai-prompt-quick-capture-count"
                style={draft.quick_capture_prompt.length > maxLength ? { color: 'var(--danger)' } : undefined}
              >
                {draft.quick_capture_prompt.length} / {maxLength}
              </span>
            </div>
            <textarea
              id="ai-prompt-quick-capture"
              rows={3}
              className={css.input}
              style={{ resize: 'vertical', lineHeight: 1.45 }}
              value={draft.quick_capture_prompt}
              disabled={saving || resetting}
              onChange={(e) => updateField('quick_capture_prompt', e.target.value)}
            />
          </div>

          <div
            style={{
              background: 'var(--window)',
              border: '1px solid var(--hairline)',
              borderRadius: 10,
              padding: '8px 12px',
            }}
          >
            <button
              type="button"
              className={css.ghostButton}
              style={{
                padding: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontWeight: 500,
                color: 'var(--text-2)',
              }}
              aria-expanded={showGuardrails}
              aria-controls="ai-prompts-locked-guardrails"
              onClick={() => setShowGuardrails((prev) => !prev)}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <span>Locked safety &amp; JSON guardrails</span>
            </button>
            {showGuardrails ? (
              <pre
                id="ai-prompts-locked-guardrails"
                data-testid="ai-prompts-locked-guardrails"
                style={{
                  margin: '8px 0 0',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--card)',
                  border: '1px solid var(--hairline)',
                  fontSize: 11.5,
                  lineHeight: 1.45,
                  color: 'var(--text-2)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  maxHeight: 220,
                  overflowY: 'auto',
                }}
              >
                {lockedGuardrails || 'Server-locked safety guardrails are enforced automatically.'}
              </pre>
            ) : null}
          </div>

          <div className={css.rowBetween} style={{ marginTop: 2 }}>
            <button
              type="button"
              className={css.button}
              disabled={saving || resetting}
              onClick={() => void handleReset()}
            >
              {resetting ? 'Resetting…' : 'Reset to defaults'}
            </button>
            <button
              type="submit"
              className={`${css.button} ${css.primaryButton}`}
              disabled={!isDirty || saving || resetting || isOverLimit}
            >
              {saving ? 'Saving…' : 'Save prompts'}
            </button>
          </div>

          {statusMsg ? (
            <p role="status" className={css.meta} style={{ margin: 0, color: 'var(--ok)' }}>
              {statusMsg}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className={css.error} style={{ margin: 0 }}>
              {error}
            </p>
          ) : null}
        </form>
      )}
    </section>
  )
}
