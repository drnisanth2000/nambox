// R17 + R18: Collapsible LLM Transparency Accordion with Interactive Highlight-to-Codebook.
// Strictly read-only inspection + custom Codebook redaction term creation; zero auto-execution.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../../app/icons'
import type { CustomCodebookRule } from './types'
import css from './ProposalCommandCenter.module.css'

export interface TransparencyAccordionProps {
  mailId: string
  isPatientClassified: boolean
  masked: boolean
  redactedPrompt: string
  rawResponse: string
  customTerms: readonly CustomCodebookRule[]
  onAddCustomTerm: (term: string, token: string) => void | Promise<void>
  onRerunWithRedaction?: () => void | Promise<void>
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
  masked,
  redactedPrompt,
  rawResponse,
  customTerms,
  onAddCustomTerm,
  onRerunWithRedaction,
  rerunning = false,
}: TransparencyAccordionProps) {
  const [open, setOpen] = useState(false)
  const [selectedText, setSelectedText] = useState('')
  const [tokenInput, setTokenInput] = useState('')
  const [savingTerm, setSavingTerm] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const promptRef = useRef<HTMLPreElement | null>(null)
  const activeMailIdRef = useRef(mailId)
  activeMailIdRef.current = mailId

  useEffect(() => {
    setSelectedText('')
    setTokenInput('')
    setStatusMsg(null)
    setSavingTerm(false)
  }, [mailId])

  useEffect(() => {
    const clear = () => {
      setSelectedText('')
      setTokenInput('')
      setStatusMsg(null)
    }
    window.addEventListener('nambox:logout', clear)
    window.addEventListener('nambox:unauthorized', clear)
    return () => {
      window.removeEventListener('nambox:logout', clear)
      window.removeEventListener('nambox:unauthorized', clear)
    }
  }, [])

  const nextAutoToken = `[CUSTOM-${String(customTerms.length + 1).padStart(2, '0')}]`

  const maskedPrompt = useMemo(
    () => applyCustomCodebookMask(redactedPrompt, customTerms),
    [redactedPrompt, customTerms],
  )
  const maskedResponse = useMemo(
    () => applyCustomCodebookMask(rawResponse, customTerms),
    [rawResponse, customTerms],
  )

  function handlePromptMouseUp() {
    if (isPatientClassified || masked) return
    const sel = window.getSelection?.()
    const raw = sel ? sel.toString().trim() : ''
    if (!raw || raw.length < 2 || raw.length > 120) {
      return
    }
    if (promptRef.current && sel && sel.anchorNode && !promptRef.current.contains(sel.anchorNode)) {
      return
    }
    setSelectedText(raw)
    setTokenInput(nextAutoToken)
    setStatusMsg(null)
  }

  async function handleSaveCustomTerm() {
    const term = selectedText.trim()
    const token = (tokenInput.trim() || nextAutoToken).replace(/\s+/g, '-')
    if (!term || savingTerm) return
    const targetMailId = mailId
    setSavingTerm(true)
    setStatusMsg(null)
    try {
      await onAddCustomTerm(term, token)
      if (activeMailIdRef.current !== targetMailId) return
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

  return (
    <div className={css.transparencyWrap} data-testid="llm-transparency-accordion">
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
            <strong>Transparency:</strong> Exact text sent to AI &amp; response · Highlight text to add to Codebook
          </span>
        </span>
      </button>

      {open ? (
        <div className={css.transparencyBody} data-testid="llm-transparency-body">
          {isPatientClassified || masked ? (
            <div className={css.transparencyBlocked} data-testid="transparency-phi-blocked">
              <Icon name="lock" size={13} />
              <span>
                Zero cloud transmission — Patient / Classified records stay strictly local and are never sent to external AI.
              </span>
            </div>
          ) : (
            <>
              <div className={css.transparencyHint}>
                Highlight any sensitive phrase in the prompt below to add it to your Codebook.
              </div>
              <div className={css.transparencyLabel}>Redacted prompt sent to AI</div>
              <pre
                ref={promptRef}
                className={css.transparencyPre}
                data-testid="transparency-redacted-prompt"
                onMouseUp={handlePromptMouseUp}
              >
                {maskedPrompt}
              </pre>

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
                    onClick={() => setSelectedText('')}
                  >
                    Cancel
                  </button>
                </div>
              ) : null}

              {customTerms.length > 0 ? (
                <div className={css.customTermsStrip} data-testid="custom-codebook-terms">
                  {customTerms.map((rule) => (
                    <span key={`${rule.term}:${rule.token}`} className={css.customTermPill}>
                      {rule.token}
                    </span>
                  ))}
                  {onRerunWithRedaction ? (
                    <button
                      type="button"
                      className={css.codebookBtn}
                      disabled={rerunning}
                      data-testid="rerun-ai-redaction-btn"
                      onClick={() => void onRerunWithRedaction()}
                    >
                      <Icon name="refresh" size={12} />
                      <span>{rerunning ? 'Re-running…' : 'Re-run AI with new redaction'}</span>
                    </button>
                  ) : null}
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
