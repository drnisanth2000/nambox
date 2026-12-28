// R17 + R18 + R3-06 + R3-07: Collapsible LLM Transparency Accordion with Editable Redacted Prompt,
// Textarea Selection Highlight-to-Codebook, Deduplicated Removable Custom Pills, and 422 leak_blocked Alert.
// Strictly draft-only inspection + custom Codebook redaction term management; zero auto-execution.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AiApiError } from '../../api/ai'
import { Icon } from '../../app/icons'
import type { CustomCodebookRule } from './types'
import css from './ProposalCommandCenter.module.css'

export interface TransparencyAccordionProps {
  mailId: string
  isPatientClassified: boolean
  patientLocalOnly?: boolean
  masked: boolean
  redactedPrompt: string
  rawResponse: string
  customTerms: readonly CustomCodebookRule[]
  /** R3-16: Which rolling context layers were included (e.g. ['Workspace', 'Person', 'Last 5']). */
  rollingContextLayers?: readonly string[]
  /** R3-16: Optional checkbox state for including rolling context on non-PHI re-runs. */
  includeRollingContext?: boolean
  onToggleIncludeRollingContext?: (include: boolean) => void
  onAddCustomTerm: (term: string, token: string) => void | Promise<void>
  onDeleteCustomTerm?: (idOrToken: string) => void | Promise<void>
  onRerunWithNewRedaction?: (editedPrompt: string) => void | Promise<void>
  /** Legacy alias for onRerunWithNewRedaction */
  onRerunWithRedaction?: (editedPrompt?: string) => void | Promise<void>
  rerunning?: boolean
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function applyCustomCodebookMask(text: string, rules: readonly CustomCodebookRule[]): string {
  if (!text || rules.length === 0) return text
  const tokenByLower = new Map<string, string>()
  const uniqueTerms: string[] = []
  for (const r of rules) {
    const trimmed = r.term.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (!tokenByLower.has(lower)) {
      tokenByLower.set(lower, r.token)
      uniqueTerms.push(trimmed)
    }
  }
  if (uniqueTerms.length === 0) return text
  uniqueTerms.sort((a, b) => b.length - a.length)
  const combined = new RegExp(uniqueTerms.map(escapeRegExp).join('|'), 'gi')
  return text.replace(combined, (match) => tokenByLower.get(match.toLowerCase()) ?? match)
}

export function TransparencyAccordion({
  mailId,
  isPatientClassified,
  patientLocalOnly = false,
  masked,
  redactedPrompt,
  rawResponse,
  customTerms,
  rollingContextLayers,
  includeRollingContext = true,
  onToggleIncludeRollingContext,
  onAddCustomTerm,
  onDeleteCustomTerm,
  onRerunWithNewRedaction,
  onRerunWithRedaction,
  rerunning = false,
}: TransparencyAccordionProps) {
  const [open, setOpen] = useState(false)
  const [selectedText, setSelectedText] = useState('')
  const [selectionHint, setSelectionHint] = useState<string | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [savingTerm, setSavingTerm] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [leakError, setLeakError] = useState<string | null>(null)
  const [localRerunning, setLocalRerunning] = useState(false)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  const userEditedPromptRef = useRef(false)
  const activeMailIdRef = useRef(mailId)
  activeMailIdRef.current = mailId

  // Deduplicate displayed custom Codebook pills by term.toLowerCase()
  const uniqueCustomTerms = useMemo(() => {
    const seen = new Set<string>()
    const out: CustomCodebookRule[] = []
    for (const rule of customTerms) {
      const lower = rule.term.trim().toLowerCase()
      if (!lower || seen.has(lower)) continue
      seen.add(lower)
      out.push(rule)
    }
    return out
  }, [customTerms])

  const maskedPrompt = useMemo(
    () => applyCustomCodebookMask(redactedPrompt, uniqueCustomTerms),
    [redactedPrompt, uniqueCustomTerms],
  )
  const maskedResponse = useMemo(
    () => applyCustomCodebookMask(rawResponse, uniqueCustomTerms),
    [rawResponse, uniqueCustomTerms],
  )

  const [editedPrompt, setEditedPrompt] = useState(maskedPrompt)

  useEffect(() => {
    userEditedPromptRef.current = false
    setEditedPrompt(applyCustomCodebookMask(redactedPrompt, uniqueCustomTerms))
    setSelectedText('')
    setSelectionHint(null)
    setTokenInput('')
    setStatusMsg(null)
    setLeakError(null)
    setSavingTerm(false)
    setDeletingKey(null)
    setLocalRerunning(false)
  }, [mailId])

  useEffect(() => {
    if (!userEditedPromptRef.current) {
      setEditedPrompt(maskedPrompt)
    }
  }, [maskedPrompt])

  useEffect(() => {
    const clear = () => {
      userEditedPromptRef.current = false
      setEditedPrompt('')
      setSelectedText('')
      setSelectionHint(null)
      setTokenInput('')
      setStatusMsg(null)
      setLeakError(null)
    }
    window.addEventListener('nambox:logout', clear)
    window.addEventListener('nambox:unauthorized', clear)
    return () => {
      window.removeEventListener('nambox:logout', clear)
      window.removeEventListener('nambox:unauthorized', clear)
    }
  }, [])

  const blockedByPolicy = masked || (isPatientClassified && patientLocalOnly)

  const nextAutoToken = useMemo(() => {
    const used = new Set(uniqueCustomTerms.map((t) => t.token.toUpperCase()))
    let n = uniqueCustomTerms.length + 1
    while (used.has(`[CUSTOM-${String(n).padStart(2, '0')}]`)) {
      n += 1
    }
    return `[CUSTOM-${String(n).padStart(2, '0')}]`
  }, [uniqueCustomTerms])

  function handleTextareaSelect() {
    if (blockedByPolicy) return
    const el = promptRef.current
    if (!el) return
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    if (end <= start) return
    const raw = el.value.slice(start, end).trim()
    if (!raw) return
    if (raw.length < 3) {
      setSelectedText('')
      setSelectionHint('Select at least 3 characters to add a phrase to the Codebook.')
      return
    }
    if (raw.length > 120) {
      setSelectedText('')
      setSelectionHint('Select a shorter phrase (up to 120 characters) for the Codebook.')
      return
    }
    setSelectionHint(null)
    setSelectedText(raw)
    setTokenInput(nextAutoToken)
    setStatusMsg(null)
  }

  async function handleSaveCustomTerm() {
    const term = selectedText.trim()
    if (term.length < 3) {
      setSelectionHint('Term must be at least 3 characters long.')
      return
    }
    const token = (tokenInput.trim() || nextAutoToken).replace(/\s+/g, '-')
    if (savingTerm) return
    const targetMailId = mailId
    setSavingTerm(true)
    setStatusMsg(null)
    setSelectionHint(null)
    setLeakError(null)
    try {
      await onAddCustomTerm(term, token)
      if (activeMailIdRef.current !== targetMailId) return
      setEditedPrompt((prev) => applyCustomCodebookMask(prev, [{ term, token }]))
      setSelectedText('')
      setTokenInput('')
      setStatusMsg(`Added Codebook rule: "${term}" → ${token}.`)
    } catch (err) {
      if (activeMailIdRef.current !== targetMailId) return
      setStatusMsg(err instanceof Error ? err.message : 'Could not save Codebook rule.')
    } finally {
      if (activeMailIdRef.current === targetMailId) setSavingTerm(false)
    }
  }

  async function handleDeleteTerm(rule: CustomCodebookRule) {
    if (!onDeleteCustomTerm || deletingKey) return
    const key = rule.id ?? rule.token
    const targetMailId = mailId
    setDeletingKey(key)
    setStatusMsg(null)
    try {
      await onDeleteCustomTerm(key)
      if (activeMailIdRef.current !== targetMailId) return
      setStatusMsg(`Removed Codebook rule ${rule.token}.`)
    } catch (err) {
      if (activeMailIdRef.current !== targetMailId) return
      setStatusMsg(err instanceof Error ? err.message : 'Could not remove Codebook rule.')
    } finally {
      if (activeMailIdRef.current === targetMailId) setDeletingKey(null)
    }
  }

  const rerunHandler = onRerunWithNewRedaction ?? onRerunWithRedaction
  const isRerunning = rerunning || localRerunning

  async function handleRerunClick() {
    if (!rerunHandler || isRerunning || blockedByPolicy) return
    const targetMailId = mailId
    setLocalRerunning(true)
    setLeakError(null)
    setStatusMsg(null)
    try {
      await rerunHandler(editedPrompt)
      if (activeMailIdRef.current !== targetMailId) return
      setStatusMsg('Re-ran AI with your edited prompt (draft only — nothing executed).')
    } catch (err) {
      if (activeMailIdRef.current !== targetMailId) return
      const isLeakBlocked =
        (err instanceof AiApiError && (err.status === 422 || err.code === 'leak_blocked'))
        || (err instanceof Error && /leak_blocked|422|unredacted|pii|phi/i.test(err.message))
      if (isLeakBlocked) {
        setLeakError(
          err instanceof Error && err.message
            ? `Leak check blocked (422): ${err.message}`
            : 'Leak check blocked (422): Possible unredacted personal or patient data detected. Redact it in the prompt or add it to the Codebook before re-running.',
        )
      } else {
        setStatusMsg(err instanceof Error ? err.message : 'Could not re-run AI with edited prompt.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) setLocalRerunning(false)
    }
  }

  const CONTEXT_LAYER_LABELS: Record<string, string> = {
    A: 'Workspace',
    B: 'Person',
    C: 'Topic',
    D: 'Last 5',
  }
  const formattedContextLayers = useMemo(() => {
    if (!rollingContextLayers || rollingContextLayers.length === 0) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of rollingContextLayers) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      const mapped = CONTEXT_LAYER_LABELS[trimmed.toUpperCase()] ?? trimmed
      if (!seen.has(mapped)) {
        seen.add(mapped)
        out.push(mapped)
      }
    }
    return out
  }, [rollingContextLayers])

  const rollingContextLabel = isPatientClassified || masked
    ? 'Context: Off (Patient / Classified)'
    : !includeRollingContext
      ? 'Context: Off'
      : formattedContextLayers.length > 0
        ? `Context: ${formattedContextLayers.join(' · ')}`
        : 'Context: None'

  return (
    <div className={css.transparencyWrap} data-testid="llm-transparency-accordion">
      <div className={css.transparencyHeaderRow}>
        <button
          type="button"
          className={css.transparencyToggle}
          aria-expanded={open}
          data-testid="llm-transparency-toggle"
          onClick={() => setOpen((v) => !v)}
        >
          <span className={css.transparencyToggleLabel}>
            <Icon name={open ? 'chev' : 'chevronRight'} size={13} />
            <span>
              <strong>Transparency:</strong> Exact text sent to AI &amp; response · Edit or highlight to Codebook
            </span>
          </span>
        </button>
        <span
          className={`${css.rollingContextBadge} ${isPatientClassified || masked ? css.rollingContextBadgeOff : ''}`}
          data-testid="rolling-context-badge"
        >
          <Icon name={isPatientClassified || masked ? 'lock' : 'memory'} size={11} />
          <span>{rollingContextLabel}</span>
        </span>
      </div>

      {open ? (
        <div className={css.transparencyBody} data-testid="llm-transparency-body">
          {blockedByPolicy ? (
            <div className={css.transparencyBlocked} data-testid="transparency-phi-blocked">
              <Icon name="lock" size={13} />
              <span>
                Zero cloud transmission — Patient / Classified records stay strictly local and are never sent to external AI.
              </span>
            </div>
          ) : (
            <>
              <div className={css.transparencyHint}>
                {isPatientClassified
                  ? 'V2-01 Presidio scrubbed — edit the prompt below or highlight any 3+ character phrase to add to your Codebook.'
                  : 'Edit the prompt below or highlight any 3+ character phrase to add it to your Codebook.'}
              </div>
              <div className={css.transparencyLabel}>Redacted prompt sent to AI (editable)</div>
              <textarea
                ref={promptRef}
                className={css.transparencyTextarea}
                maxLength={8000}
                rows={5}
                aria-label="Redacted prompt sent to AI"
                data-testid="transparency-prompt-textarea"
                value={editedPrompt}
                onChange={(e) => {
                  userEditedPromptRef.current = true
                  setEditedPrompt(e.target.value)
                  setLeakError(null)
                }}
                onSelect={handleTextareaSelect}
                onMouseUp={handleTextareaSelect}
                onKeyUp={handleTextareaSelect}
              />

              {selectionHint ? (
                <div className={css.attMeta} role="status" data-testid="codebook-selection-hint">
                  {selectionHint}
                </div>
              ) : null}

              {selectedText ? (
                <div className={css.highlightBar} data-testid="highlight-to-codebook-bar">
                  <span className={css.attMeta}>
                    Selected: <strong>{selectedText}</strong>
                  </span>
                  <input
                    type="text"
                    className={css.input}
                    aria-label="Codebook placeholder token"
                    data-testid="codebook-token-input"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className={css.codebookBtn}
                    disabled={savingTerm}
                    data-testid="highlight-to-codebook-btn"
                    onClick={() => void handleSaveCustomTerm()}
                  >
                    {savingTerm ? 'Saving…' : '+ Code in Codebook'}
                  </button>
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    onClick={() => {
                      setSelectedText('')
                      setSelectionHint(null)
                    }}
                  >
                    Cancel
                  </button>
                </div>
              ) : null}

              {uniqueCustomTerms.length > 0 ? (
                <div className={css.customTermsStrip} data-testid="custom-codebook-terms">
                  {uniqueCustomTerms.map((rule) => {
                    const key = rule.id ?? rule.token
                    return (
                      <span
                        key={rule.term.toLowerCase()}
                        className={css.customTermPill}
                        data-testid={`custom-codebook-pill-${rule.token}`}
                      >
                        <span>{rule.token}</span>
                        {onDeleteCustomTerm ? (
                          <button
                            type="button"
                            className={css.customTermRemoveBtn}
                            aria-label={`Remove ${rule.token}`}
                            disabled={deletingKey === key}
                            data-testid={`remove-codebook-pill-${rule.token}`}
                            onClick={() => void handleDeleteTerm(rule)}
                          >
                            ×
                          </button>
                        ) : null}
                      </span>
                    )
                  })}
                </div>
              ) : null}

              {rerunHandler || (!isPatientClassified && onToggleIncludeRollingContext) ? (
                <div className={css.inlineRow} style={{ marginTop: 6, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  {rerunHandler ? (
                    <button
                      type="button"
                      className={css.codebookBtn}
                      disabled={isRerunning || !editedPrompt.trim()}
                      data-testid="rerun-ai-redaction-btn"
                      onClick={() => void handleRerunClick()}
                    >
                      <Icon name="refresh" size={12} />
                      <span>{isRerunning ? 'Re-running…' : 'Re-run AI with edited prompt'}</span>
                    </button>
                  ) : null}
                  {!isPatientClassified && onToggleIncludeRollingContext ? (
                    <label className={css.rollingContextToggleLabel}>
                      <input
                        type="checkbox"
                        checked={includeRollingContext}
                        data-testid="include-rolling-context-checkbox"
                        onChange={(e) => onToggleIncludeRollingContext(e.target.checked)}
                      />
                      <span>Include rolling context</span>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {leakError ? (
                <div className={css.retryBanner} role="alert" data-testid="transparency-leak-error">
                  <Icon name="alert" size={13} />
                  <span>{leakError}</span>
                </div>
              ) : null}

              {statusMsg ? (
                <div className={css.aiDraftNotice} role="status" data-testid="codebook-status-msg">
                  {statusMsg}
                </div>
              ) : null}

              <div className={css.transparencyLabel} style={{ marginTop: 8 }}>Raw model response</div>
              <pre className={css.transparencyPre} data-testid="transparency-raw-response">
                {maskedResponse}
              </pre>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
