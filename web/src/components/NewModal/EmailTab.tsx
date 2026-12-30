// GB8 (V2-20): + New -> Email / Reply composer wired to verified Gmail send-as per workspace,
// 4 explicit retention choices, and optional Waiting for Reply (N days).
// Never sends email directly: submits an approval-gated §11 proposal.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  fetchVerifiedSendAs,
  proposeComposeEmail,
  RETENTION_OPTIONS,
  type ComposeEmailPayload,
  type ComposeEmailResponse,
  type EmailRetentionChoice,
  type VerifiedSendAsIdentity,
} from '../../api/workflows'
import { listAllSnippets, type SnippetItem } from '../../api/snippets'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import './NewModal.css'

export interface EmailTabProps {
  mode?: 'new' | 'reply'
  replyToMailId?: string | null
  initialWorkspace?: string
  workspaces?: readonly string[]
  initialTo?: string
  initialSubject?: string
  /** Verified send-as identities. When omitted, EmailTab loads them from `/api/v1/workflows/send-as` (failing closed to `[]`). */
  sendAsIdentities?: readonly VerifiedSendAsIdentity[]
  /** Optional preloaded snippets for 1-click compose insertion (when omitted, loaded lazily on button click). */
  snippets?: readonly SnippetItem[]
  onPropose?: (payload: ComposeEmailPayload, idempotencyKey?: string) => Promise<ComposeEmailResponse>
  onNavigateSettings?: () => void
}

function parseAddressList(raw: string): string[] {
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function makeIntentIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `compose-intent-${crypto.randomUUID()}`
  }
  return `compose-intent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function EmailTab({
  mode = 'new',
  replyToMailId = null,
  initialWorkspace,
  workspaces: providedWorkspaces = [],
  initialTo = '',
  initialSubject = '',
  sendAsIdentities,
  snippets: providedSnippets,
  onPropose,
  onNavigateSettings,
}: EmailTabProps) {
  const [loadedIdentities, setLoadedIdentities] = useState<readonly VerifiedSendAsIdentity[]>([])
  const [loadingSendAs, setLoadingSendAs] = useState<boolean>(sendAsIdentities === undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState<number>(0)

  const [snippetMenuOpen, setSnippetMenuOpen] = useState<boolean>(false)
  const [loadedSnippets, setLoadedSnippets] = useState<readonly SnippetItem[]>([])
  const [loadingSnippets, setLoadingSnippets] = useState<boolean>(false)
  const [snippetLoadError, setSnippetLoadError] = useState<string | null>(null)
  const snippetsFetchedRef = useRef<boolean>(false)
  const bodyRef = useRef<HTMLTextAreaElement | null>(null)

  const retryLoadSendAs = useCallback(() => {
    setLoadError(null)
    setLoadAttempt((n) => n + 1)
  }, [])

  useEffect(() => {
    if (sendAsIdentities !== undefined) {
      setLoadingSendAs(false)
      setLoadError(null)
      return
    }
    let cancelled = false
    setLoadingSendAs(true)
    setLoadError(null)
    fetchVerifiedSendAs()
      .then((ids) => {
        if (!cancelled) {
          setLoadedIdentities(ids)
          setLoadError(null)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadedIdentities([])
          setLoadError(err instanceof Error ? err.message : 'Could not load verified send-as addresses.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSendAs(false)
      })
    return () => {
      cancelled = true
    }
  }, [sendAsIdentities, loadAttempt])

  const effectiveIdentities = useMemo(
    () => (sendAsIdentities ?? loadedIdentities).filter((id) => id.verified),
    [sendAsIdentities, loadedIdentities],
  )

  const workspaces = useMemo(() => {
    const unique = new Set<string>()
    for (const id of effectiveIdentities) {
      unique.add(id.workspace)
    }
    for (const ws of providedWorkspaces) {
      if (ws.trim()) unique.add(ws.trim())
    }
    return [...unique]
  }, [effectiveIdentities, providedWorkspaces])

  const [workspace, setWorkspace] = useState<string>(initialWorkspace ?? '')
  const [fromAddress, setFromAddress] = useState<string>('')

  // Synchronize workspace & fromAddress whenever verified identities arrive or change asynchronously.
  // Matches initialWorkspace case-insensitively and retains the matched identity's canonical workspace casing.
  useEffect(() => {
    const matchedInitial = initialWorkspace
      ? workspaces.find((ws) => ws.toLowerCase() === initialWorkspace.trim().toLowerCase())
      : undefined
    const nextWs = workspaces.includes(workspace)
      ? workspace
      : (matchedInitial ?? workspaces[0] ?? '')
    if (nextWs !== workspace) {
      setWorkspace(nextWs)
    }
    const matchingForWs = effectiveIdentities.filter((id) => id.workspace.toLowerCase() === nextWs.toLowerCase())
    const stillValid = matchingForWs.some((id) => id.address === fromAddress)
    if (!stillValid) {
      setFromAddress(matchingForWs[0]?.address ?? '')
    }
  }, [effectiveIdentities, workspaces, workspace, fromAddress, initialWorkspace])

  const workspaceIdentities = useMemo(
    () => effectiveIdentities.filter((id) => id.workspace === workspace),
    [effectiveIdentities, workspace],
  )

  const [toInput, setToInput] = useState<string>(initialTo)
  const [ccInput, setCcInput] = useState<string>('')
  const [subject, setSubject] = useState<string>(initialSubject)
  const [body, setBody] = useState<string>('')
  const [retention, setRetention] = useState<EmailRetentionChoice>('keep_short_summary')
  const [waitEnabled, setWaitEnabled] = useState<boolean>(false)
  const [waitDays, setWaitDays] = useState<number>(3)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ComposeEmailResponse | null>(null)

  // One idempotency key per submission intent; resets whenever form inputs change or after success.
  const intentKeyRef = useRef<string | null>(null)
  useEffect(() => {
    intentKeyRef.current = null
  }, [mode, replyToMailId, workspace, fromAddress, toInput, ccInput, subject, body, retention, waitEnabled, waitDays])

  const handleWorkspaceChange = (nextWs: string) => {
    setWorkspace(nextWs)
    const nextMatch = effectiveIdentities.find((id) => id.workspace === nextWs)
    setFromAddress(nextMatch?.address ?? '')
    setError(null)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setResult(null)

    if (loadError) {
      setError('Verified Gmail send-as addresses could not be loaded. Retry before proposing.')
      return
    }
    if (!workspace || !fromAddress) {
      setError('No verified Gmail send-as address is configured for this workspace.')
      return
    }

    const to = parseAddressList(toInput)
    const cc = parseAddressList(ccInput)
    if (to.length === 0) {
      setError('Enter at least one recipient email address.')
      return
    }
    if (!subject.trim()) {
      setError('Enter a subject line.')
      return
    }
    if (!body.trim()) {
      setError('Enter a message body.')
      return
    }

    const payload: ComposeEmailPayload = {
      mode,
      ...(mode === 'reply' && replyToMailId ? { reply_to_mail_id: replyToMailId } : {}),
      workspace,
      from_address: fromAddress,
      to,
      ...(cc.length > 0 ? { cc } : {}),
      subject: subject.trim(),
      body: body.trim(),
      retention,
      ...(waitEnabled ? { waiting_for_reply_days: waitDays } : {}),
    }

    const idempotencyKey = intentKeyRef.current ?? makeIntentIdempotencyKey()
    intentKeyRef.current = idempotencyKey

    setSubmitting(true)
    try {
      const response = onPropose
        ? await onPropose(payload, idempotencyKey)
        : await proposeComposeEmail(payload, idempotencyKey)
      intentKeyRef.current = null
      setResult(response)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create email proposal.')
    } finally {
      setSubmitting(false)
    }
  }

  const noVerifiedSendAs = !loadingSendAs && !loadError && effectiveIdentities.length === 0

  return (
    <form className="nb-email-form" onSubmit={handleSubmit} data-testid="compose-email-form">
      {loadError && (
        <div role="alert" className="nb-alert-error" data-testid="send-as-load-error">
          <span>{loadError} </span>
          <button type="button" className="nb-btn-secondary" onClick={retryLoadSendAs}>
            Retry
          </button>
        </div>
      )}

      {noVerifiedSendAs && (
        <div role="alert" className="nb-alert-error" data-testid="send-as-unconfigured">
          <span>
            No verified Gmail send-as addresses are configured yet. Configure verified workspace addresses before proposing outgoing mail.{' '}
          </span>
          <Link
            to="/settings"
            data-testid="email-tab-configure-send-as"
            onClick={(e) => {
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                onNavigateSettings?.()
              }
            }}
          >
            Configure Send-As in Settings →
          </Link>
        </div>
      )}

      <div className="nb-email-grid">
        <div className="nb-field">
          <label htmlFor="nb-email-workspace">Workspace</label>
          <select
            id="nb-email-workspace"
            value={workspace}
            disabled={workspaces.length === 0}
            onChange={(e) => handleWorkspaceChange(e.target.value)}
          >
            {workspaces.length === 0 ? (
              <option value="">No configured workspaces</option>
            ) : (
              workspaces.map((ws) => (
                <option key={ws} value={ws}>
                  {ws}
                </option>
              ))
            )}
          </select>
        </div>

        <div className="nb-field">
          <label htmlFor="nb-email-from">Verified Gmail send-as</label>
          <select
            id="nb-email-from"
            value={fromAddress}
            disabled={workspaceIdentities.length === 0}
            onChange={(e) => setFromAddress(e.target.value)}
            data-testid="send-as-select"
          >
            {workspaceIdentities.length === 0 ? (
              <option value="">{loadingSendAs ? 'Loading verified addresses…' : 'None configured'}</option>
            ) : (
              workspaceIdentities.map((id) => (
                <option key={id.address} value={id.address}>
                  {id.display_name} ({id.address})
                </option>
              ))
            )}
          </select>
          {workspace && fromAddress && (
            <span className="nb-send-as-badge" data-testid="send-as-verified-badge">
              ✓ Verified send-as for {workspace}
            </span>
          )}
        </div>
      </div>

      <div className="nb-email-grid">
        <div className="nb-field">
          <label htmlFor="nb-email-to">To</label>
          <input
            id="nb-email-to"
            type="text"
            placeholder="recipient@example.test"
            value={toInput}
            onChange={(e) => setToInput(e.target.value)}
          />
        </div>
        <div className="nb-field">
          <label htmlFor="nb-email-cc">Cc (optional)</label>
          <input
            id="nb-email-cc"
            type="text"
            placeholder="cc@example.test"
            value={ccInput}
            onChange={(e) => setCcInput(e.target.value)}
          />
        </div>
      </div>

      <div className="nb-field">
        <label htmlFor="nb-email-subject">Subject</label>
        <input
          id="nb-email-subject"
          type="text"
          placeholder="Subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
        />
      </div>

      <div className="nb-field">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <label htmlFor="nb-email-body">Message</label>
          <button
            type="button"
            className="nb-btn-secondary"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '4px 9px', fontSize: '12px' }}
            aria-expanded={snippetMenuOpen}
            data-testid="email-insert-snippet-btn"
            onClick={() => {
              const nextOpen = !snippetMenuOpen
              setSnippetMenuOpen(nextOpen)
              if (nextOpen && providedSnippets === undefined && !snippetsFetchedRef.current) {
                snippetsFetchedRef.current = true
                setLoadingSnippets(true)
                setSnippetLoadError(null)
                listAllSnippets()
                  .then((res) => {
                    setLoadedSnippets(res.snippets)
                  })
                  .catch((err) => {
                    snippetsFetchedRef.current = false
                    setSnippetLoadError(err instanceof Error ? err.message : 'Could not load snippets.')
                  })
                  .finally(() => {
                    setLoadingSnippets(false)
                  })
              }
            }}
          >
            <Icon name="snippet" size={13} />
            <span>Insert snippet</span>
          </button>
        </div>

        {snippetMenuOpen && (
          <div
            data-testid="email-snippet-picker"
            style={{
              border: '1px solid var(--hairline, #DCE5F2)',
              borderRadius: '10px',
              background: 'var(--ground, #EEF3FA)',
              padding: '8px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              maxHeight: '180px',
              overflowY: 'auto',
            }}
          >
            {loadingSnippets ? (
              <span style={{ fontSize: '12px', color: 'var(--text-3, #7488A0)' }}>Loading snippets…</span>
            ) : snippetLoadError ? (
              <span style={{ fontSize: '12px', color: 'var(--danger, #DC2626)' }}>{snippetLoadError}</span>
            ) : (() => {
              const allSnippets = providedSnippets ?? loadedSnippets
              const wsLower = workspace.trim().toLowerCase()
              const sorted = [...allSnippets].sort((a, b) => {
                const aMatch = wsLower && (a.workspace ?? '').toLowerCase() === wsLower ? 0 : (a.workspace ? 2 : 1)
                const bMatch = wsLower && (b.workspace ?? '').toLowerCase() === wsLower ? 0 : (b.workspace ? 2 : 1)
                if (aMatch !== bMatch) return aMatch - bMatch
                return a.order_index - b.order_index
              })
              if (sorted.length === 0) {
                return (
                  <span style={{ fontSize: '12px', color: 'var(--text-3, #7488A0)' }}>
                    No snippets saved yet.
                  </span>
                )
              }
              return sorted.map((snip) => (
                <button
                  key={snip.id}
                  type="button"
                  data-testid={`email-snippet-option-${snip.id}`}
                  onClick={() => {
                    setBody((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${snip.body}` : snip.body))
                    setSnippetMenuOpen(false)
                    bodyRef.current?.focus()
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '6px 8px',
                    borderRadius: '8px',
                    border: '1px solid var(--hairline, #DCE5F2)',
                    background: 'var(--window, #FFFFFF)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '2px',
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text, #102A43)' }}>
                    {snip.title}
                    {snip.workspace ? ` · ${snip.workspace}` : ''}
                  </span>
                  <span
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--text-3, #7488A0)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {snip.lines[0] ?? snip.body}
                  </span>
                </button>
              ))
            })()}
          </div>
        )}

        <textarea
          ref={bodyRef}
          id="nb-email-body"
          placeholder="Write your email…"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      </div>

      <fieldset className="nb-retention-group" data-testid="retention-choices">
        <legend>NamBox Retention</legend>
        <div className="nb-retention-options">
          {RETENTION_OPTIONS.map((opt) => {
            const active = retention === opt.value
            return (
              <label
                key={opt.value}
                className={`nb-retention-option${active ? ' nb-retention-option--active' : ''}`}
                data-testid={`retention-option-${opt.value}`}
              >
                <input
                  type="radio"
                  name="email-retention"
                  value={opt.value}
                  checked={active}
                  onChange={() => setRetention(opt.value)}
                />
                <span>
                  <span className="nb-retention-option__title">{opt.label}</span>
                  <span className="nb-retention-option__hint">{opt.hint}</span>
                </span>
              </label>
            )
          })}
        </div>
      </fieldset>

      <div className="nb-waiting-row">
        <label htmlFor="nb-waiting-toggle">
          <input
            id="nb-waiting-toggle"
            type="checkbox"
            checked={waitEnabled}
            onChange={(e) => setWaitEnabled(e.target.checked)}
          />
          Waiting for Reply (N days)
        </label>
        {waitEnabled && (
          <label htmlFor="nb-waiting-days">
            Days
            <input
              id="nb-waiting-days"
              type="number"
              min={1}
              max={90}
              value={waitDays}
              onChange={(e) => setWaitDays(Math.max(1, Math.min(90, Number(e.target.value) || 1)))}
              data-testid="waiting-days-input"
            />
          </label>
        )}
      </div>

      {error && (
        <div role="alert" className="nb-alert-error" data-testid="compose-email-error">
          <span>{error}</span>
          {/send-as/i.test(error) ? (
            <>
              {' '}
              <Link
                to="/settings"
                data-testid="email-tab-error-configure-send-as"
                onClick={(e) => {
                  if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                    onNavigateSettings?.()
                  }
                }}
              >
                Configure Send-As in Settings →
              </Link>
            </>
          ) : null}
        </div>
      )}

      {result && (
        <div role="status" className="nb-alert-ok" data-testid="compose-email-status">
          {result.action_type === 'mail.save_draft'
            ? 'Proposal created to save draft in Gmail Drafts (awaiting your approval).'
            : `Proposal created (${result.action_type}) — awaiting your approval before sending.`}
          {result.retention === 'dont_retain' ? ' Zero body or summary will be retained in NamBox.' : ''}
          {result.waiting_for_reply_days ? ` Tracking Waiting for Reply (${result.waiting_for_reply_days}d).` : ''}
        </div>
      )}

      <div className="nb-email-footer">
        <span className="nb-approval-note">
          Nothing is sent or changed in Gmail without your approval. Submits a pending proposal.
        </span>
        <button type="submit" className="nb-btn-primary" disabled={submitting || noVerifiedSendAs || loadingSendAs || Boolean(loadError)}>
          {submitting
            ? 'Proposing…'
            : retention === 'save_gmail_draft'
              ? 'Propose Gmail Draft'
              : mode === 'reply'
                ? 'Propose Reply'
                : 'Propose Email'}
        </button>
      </div>
    </form>
  )
}
