// GB8 (V2-20): + New -> Email / Reply composer wired to verified Gmail send-as per workspace,
// 4 explicit retention choices, and optional Waiting for Reply (N days).
// Never sends email directly: submits an approval-gated §11 proposal.
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  fetchVerifiedSendAs,
  proposeComposeEmail,
  RETENTION_OPTIONS,
  type ComposeEmailPayload,
  type ComposeEmailResponse,
  type EmailRetentionChoice,
  type VerifiedSendAsIdentity,
} from '../../api/workflows'
import './NewModal.css'

export interface EmailTabProps {
  mode?: 'new' | 'reply'
  replyToMailId?: string | null
  initialWorkspace?: string
  initialTo?: string
  initialSubject?: string
  /** Verified send-as identities. When omitted, EmailTab loads them from `/api/v1/workflows/send-as` (failing closed to `[]`). */
  sendAsIdentities?: readonly VerifiedSendAsIdentity[]
  onPropose?: (payload: ComposeEmailPayload) => Promise<ComposeEmailResponse>
}

function parseAddressList(raw: string): string[] {
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function EmailTab({
  mode = 'new',
  replyToMailId = null,
  initialWorkspace,
  initialTo = '',
  initialSubject = '',
  sendAsIdentities,
  onPropose,
}: EmailTabProps) {
  const [loadedIdentities, setLoadedIdentities] = useState<readonly VerifiedSendAsIdentity[]>([])
  const [loadingSendAs, setLoadingSendAs] = useState<boolean>(sendAsIdentities === undefined)

  useEffect(() => {
    if (sendAsIdentities !== undefined) {
      setLoadingSendAs(false)
      return
    }
    let cancelled = false
    setLoadingSendAs(true)
    fetchVerifiedSendAs()
      .then((ids) => {
        if (!cancelled) setLoadedIdentities(ids)
      })
      .catch(() => {
        if (!cancelled) setLoadedIdentities([])
      })
      .finally(() => {
        if (!cancelled) setLoadingSendAs(false)
      })
    return () => {
      cancelled = true
    }
  }, [sendAsIdentities])

  const effectiveIdentities = useMemo(
    () => (sendAsIdentities ?? loadedIdentities).filter((id) => id.verified),
    [sendAsIdentities, loadedIdentities],
  )

  const workspaces = useMemo(() => {
    const unique = new Set<string>()
    for (const id of effectiveIdentities) {
      unique.add(id.workspace)
    }
    return [...unique]
  }, [effectiveIdentities])

  const [workspace, setWorkspace] = useState<string>(initialWorkspace ?? '')
  const [fromAddress, setFromAddress] = useState<string>('')

  // Synchronize workspace & fromAddress whenever verified identities arrive or change asynchronously.
  useEffect(() => {
    if (effectiveIdentities.length === 0) {
      setWorkspace('')
      setFromAddress('')
      return
    }
    const nextWs = workspaces.includes(workspace)
      ? workspace
      : initialWorkspace && workspaces.includes(initialWorkspace)
        ? initialWorkspace
        : (workspaces[0] ?? '')
    if (nextWs !== workspace) {
      setWorkspace(nextWs)
    }
    const matchingForWs = effectiveIdentities.filter((id) => id.workspace === nextWs)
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

    setSubmitting(true)
    try {
      const response = onPropose
        ? await onPropose(payload)
        : await proposeComposeEmail(payload)
      setResult(response)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create email proposal.')
    } finally {
      setSubmitting(false)
    }
  }

  const noVerifiedSendAs = !loadingSendAs && effectiveIdentities.length === 0

  return (
    <form className="nb-email-form" onSubmit={handleSubmit} data-testid="compose-email-form">
      {noVerifiedSendAs && (
        <div role="alert" className="nb-alert-error" data-testid="send-as-unconfigured">
          No verified Gmail send-as addresses are configured yet. Configure verified workspace addresses in Settings before proposing outgoing mail.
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
        <label htmlFor="nb-email-body">Message</label>
        <textarea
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
          {error}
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
        <button type="submit" className="nb-btn-primary" disabled={submitting || noVerifiedSendAs || loadingSendAs}>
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
