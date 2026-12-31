// V2-38: Department Context Overlays & Proposal-Gated "Update Context?" Diffs card in Settings.
// Manages lazy Department Overlays (with owner-locked Pinned Facts + C3 leak feedback) and
// review/approve/decline of pending §11 `context.update_diff` proposals.
// V2-25: Deterministically wipes all in-memory overlay & diff state on 401, logout, or CF_REAUTH_EVENT.
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  applyApprovedContextDiff,
  approveContextDiffAction,
  ContextApiError,
  deleteDepartmentOverlay,
  listContextDiffs,
  listDepartmentOverlays,
  refuseContextDiffAction,
  saveDepartmentOverlay,
  UNAUTHORIZED_EVENT,
  type ContextDiffProposal,
  type DepartmentContextOverlay,
} from '../../api/context'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import css from './Settings.module.css'

export interface DepartmentContextSectionProps {
  /** Optional custom fetch implementation for deterministic unit tests. */
  fetchImpl?: typeof globalThis.fetch
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).filter(Boolean).length
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function isLeakOrPhiError(err: unknown): boolean {
  if (err instanceof ContextApiError) {
    return (
      err.code === 'context_card_pii_blocked'
      || err.code === 'department_context_phi_blocked'
      || err.code === 'context_source_phi_blocked'
    )
  }
  return false
}

export function DepartmentContextSection({ fetchImpl }: DepartmentContextSectionProps = {}) {
  const [overlays, setOverlays] = useState<DepartmentContextOverlay[]>([])
  const [diffs, setDiffs] = useState<ContextDiffProposal[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [leakError, setLeakError] = useState<string | null>(null)

  // Overlay form state
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [workspaceKey, setWorkspaceKey] = useState('')
  const [departmentKey, setDepartmentKey] = useState('')
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [pinnedFactsText, setPinnedFactsText] = useState('')

  const mountedRef = useRef(true)
  const wipeGenRef = useRef(0)
  const dataGenRef = useRef(0)
  const editingKeyRef = useRef<string | null>(null)
  editingKeyRef.current = editingKey
  const approvalKeysRef = useRef<Map<string, string>>(new Map())
  const declineKeysRef = useRef<Map<string, string>>(new Map())

  const wipeMemoryState = useCallback(() => {
    wipeGenRef.current += 1
    dataGenRef.current += 1
    approvalKeysRef.current.clear()
    declineKeysRef.current.clear()
    setOverlays([])
    setDiffs([])
    setEditingKey(null)
    setWorkspaceKey('')
    setDepartmentKey('')
    setTitle('')
    setSummary('')
    setPinnedFactsText('')
    setStatusMsg(null)
    setErrorMsg(null)
    setLeakError(null)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const onWipeEvent = () => {
      if (mountedRef.current) wipeMemoryState()
    }
    window.addEventListener(CF_REAUTH_EVENT, onWipeEvent)
    window.addEventListener(UNAUTHORIZED_EVENT, onWipeEvent)
    return () => {
      mountedRef.current = false
      window.removeEventListener(CF_REAUTH_EVENT, onWipeEvent)
      window.removeEventListener(UNAUTHORIZED_EVENT, onWipeEvent)
    }
  }, [wipeMemoryState])

  const loadAll = useCallback(async () => {
    const gen = wipeGenRef.current
    const dataGen = dataGenRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const opts = fetchImpl ? { fetchImpl } : undefined
      const [overlayList, diffList] = await Promise.all([
        listDepartmentOverlays(undefined, opts).catch((err) => {
          if (err instanceof ContextApiError && (err.status === 404 || err.status === 501)) return []
          throw err
        }),
        listContextDiffs('waiting', opts).catch((err) => {
          if (err instanceof ContextApiError && (err.status === 404 || err.status === 501)) return []
          throw err
        }),
      ])
      if (!mountedRef.current || wipeGenRef.current !== gen || dataGenRef.current !== dataGen) return
      setOverlays(overlayList)
      setDiffs(diffList)
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      if (err instanceof ContextApiError && err.status === 401) {
        wipeMemoryState()
        return
      }
      setErrorMsg(err instanceof Error ? err.message : 'Could not load department overlays.')
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [fetchImpl, wipeMemoryState])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  function resetForm() {
    setEditingKey(null)
    setWorkspaceKey('')
    setDepartmentKey('')
    setTitle('')
    setSummary('')
    setPinnedFactsText('')
  }

  function startEditOverlay(overlay: DepartmentContextOverlay) {
    setEditingKey(`${overlay.workspace_key}/${overlay.department_key}`)
    setWorkspaceKey(overlay.workspace_key)
    setDepartmentKey(overlay.department_key)
    setTitle(overlay.title)
    setSummary(overlay.summary)
    setPinnedFactsText(overlay.pinned_facts.join('\n'))
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
  }

  async function handleSaveOverlay(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    const ws = workspaceKey.trim().toLowerCase()
    const dept = departmentKey.trim().toLowerCase()
    const cleanTitle = title.trim()
    const cleanSummary = summary.trim()
    if (!ws || !dept) {
      setErrorMsg('Enter both workspace and department keys (lowercase slugs, e.g. company / accounts).')
      return
    }
    if (!cleanTitle) {
      setErrorMsg('Enter an overlay title.')
      return
    }
    const gen = wipeGenRef.current
    setSaving(true)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      const saved = await saveDepartmentOverlay(
        {
          workspace_key: ws,
          department_key: dept,
          title: cleanTitle,
          summary: cleanSummary,
          pinned_facts: splitLines(pinnedFactsText),
        },
        fetchImpl ? { fetchImpl } : undefined,
      )
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      dataGenRef.current += 1
      setOverlays((prev) => {
        const next = prev.filter(
          (item) => !(item.workspace_key === saved.workspace_key && item.department_key === saved.department_key),
        )
        return [...next, saved].sort((a, b) =>
          `${a.workspace_key}/${a.department_key}`.localeCompare(`${b.workspace_key}/${b.department_key}`),
        )
      })
      resetForm()
      setStatusMsg(`Saved department overlay ${saved.workspace_key}/${saved.department_key}.`)
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      if (err instanceof ContextApiError && err.status === 401) {
        wipeMemoryState()
        return
      }
      if (isLeakOrPhiError(err)) {
        const hitsText = err instanceof ContextApiError && err.hits?.length
          ? ` Detected: ${err.hits.join(', ')}.`
          : ''
        setLeakError(
          `${err instanceof Error ? err.message : 'Blocked by Codebook C3 privacy check.'}${hitsText}`,
        )
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Could not save department overlay.')
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  async function handleDeleteOverlay(overlay: DepartmentContextOverlay) {
    const gen = wipeGenRef.current
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      await deleteDepartmentOverlay(
        overlay.workspace_key,
        overlay.department_key,
        fetchImpl ? { fetchImpl } : undefined,
      )
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      dataGenRef.current += 1
      setOverlays((prev) =>
        prev.filter(
          (item) => !(item.workspace_key === overlay.workspace_key && item.department_key === overlay.department_key),
        ),
      )
      if (editingKeyRef.current === `${overlay.workspace_key}/${overlay.department_key}`) {
        resetForm()
      }
      setStatusMsg(`Removed overlay ${overlay.workspace_key}/${overlay.department_key}.`)
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      if (err instanceof ContextApiError && err.status === 401) {
        wipeMemoryState()
        return
      }
      setErrorMsg(err instanceof Error ? err.message : 'Could not remove department overlay.')
    }
  }

  async function handleApproveAndApply(item: ContextDiffProposal) {
    if (busyProposalId) return
    const gen = wipeGenRef.current
    setBusyProposalId(item.proposal.id)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    const opts = fetchImpl ? { fetchImpl } : undefined
    let approvedNow = item.proposal.state === 'approved'
    try {
      if (!approvedNow) {
        let approvalKey = approvalKeysRef.current.get(item.proposal.id)
        if (!approvalKey) {
          approvalKey = `ctx-diff-approve-${item.proposal.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          approvalKeysRef.current.set(item.proposal.id, approvalKey)
        }
        try {
          await approveContextDiffAction(
            item.proposal.id,
            item.proposal.action_hash,
            approvalKey,
            opts,
          )
          approvalKeysRef.current.delete(item.proposal.id)
        } catch (approveErr) {
          // Definitive HTTP rejection (e.g. 423 Kill Switch): clear key so retry gets a fresh Idempotency-Key.
          // Unknown outcome (network error/timeout): keep key so retry is safely idempotent.
          if (approveErr instanceof ContextApiError) {
            approvalKeysRef.current.delete(item.proposal.id)
          }
          throw approveErr
        }
        approvedNow = true
        if (!mountedRef.current || wipeGenRef.current !== gen) return
        dataGenRef.current += 1
        setDiffs((prev) =>
          prev.map((d) =>
            d.proposal.id === item.proposal.id
              ? { ...d, proposal: { ...d.proposal, state: 'approved' } }
              : d,
          ),
        )
      }
      const applied = await applyApprovedContextDiff(
        item.proposal.id,
        item.proposal.action_hash,
        opts,
      )
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      dataGenRef.current += 1
      setDiffs((prev) => prev.filter((d) => d.proposal.id !== item.proposal.id))
      setStatusMsg(
        `Applied context update to ${applied.workspace_key}${applied.department_key ? `/${applied.department_key}` : ''}.`,
      )
      await loadAll()
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      if (err instanceof ContextApiError && err.status === 401) {
        wipeMemoryState()
        return
      }
      if (isLeakOrPhiError(err)) {
        setLeakError(err instanceof Error ? err.message : 'Blocked by Codebook C3 privacy check.')
      } else {
        const msg = err instanceof Error
          ? err.message
          : approvedNow
            ? 'Diff was approved, but applying failed — click "Apply approved diff" to retry.'
            : 'Could not apply context diff.'
        if (err instanceof ContextApiError && err.status === 409) {
          // Refresh diffs so a settled stale proposal leaves the list cleanly, then preserve the error banner.
          await loadAll()
          if (!mountedRef.current || wipeGenRef.current !== gen) return
        }
        setErrorMsg(msg)
      }
    } finally {
      if (mountedRef.current) setBusyProposalId(null)
    }
  }

  async function handleDeclineDiff(item: ContextDiffProposal) {
    if (busyProposalId) return
    const gen = wipeGenRef.current
    setBusyProposalId(item.proposal.id)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      let declineKey = declineKeysRef.current.get(item.proposal.id)
      if (!declineKey) {
        declineKey = `ctx-diff-decline-${item.proposal.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        declineKeysRef.current.set(item.proposal.id, declineKey)
      }
      try {
        await refuseContextDiffAction(
          item.proposal.id,
          'not_wanted',
          'Declined in Settings',
          declineKey,
          fetchImpl ? { fetchImpl } : undefined,
        )
        declineKeysRef.current.delete(item.proposal.id)
      } catch (declineErr) {
        // Definitive HTTP rejection: clear key so retry generates a fresh Idempotency-Key.
        // Unknown outcome (network error/timeout): retain key so retry is safely idempotent.
        if (declineErr instanceof ContextApiError) {
          declineKeysRef.current.delete(item.proposal.id)
        }
        throw declineErr
      }
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      dataGenRef.current += 1
      setDiffs((prev) => prev.filter((d) => d.proposal.id !== item.proposal.id))
      setStatusMsg('Declined context update proposal.')
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== gen) return
      if (err instanceof ContextApiError && err.status === 401) {
        wipeMemoryState()
        return
      }
      setErrorMsg(err instanceof Error ? err.message : 'Could not decline context diff.')
    } finally {
      if (mountedRef.current) setBusyProposalId(null)
    }
  }

  const wordCount = countWords(summary)

  return (
    <section
      className={css.card}
      aria-labelledby="settings-department-context"
      data-testid="department-context-section"
    >
      <div className={css.rowBetween}>
        <h2 id="settings-department-context" className={css.cardTitle} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="14" width="7" height="7" rx="1" />
            <path d="M10 6.5h4M17.5 10v4" />
          </svg>
          Department overlays &amp; context diffs
        </h2>
        <span className={css.badge}>
          {overlays.length} overlays · {diffs.length} pending
        </span>
      </div>

      <p className={css.cardLead}>
        Lazy department overlays refine workspace context only when a matching department is active.
        Context updates are strictly proposal-gated and checked by Codebook C3 (no Clinic, Patient, or Vault data).
      </p>

      {leakError ? (
        <div
          role="alert"
          data-testid="department-context-leak-alert"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px solid var(--danger, #c43e3e)',
            background: 'rgba(196, 62, 62, 0.08)',
            color: 'var(--danger, #c43e3e)',
            fontSize: 12.5,
            marginBottom: 10,
          }}
        >
          <strong>Privacy guard blocked save:</strong> {leakError}
        </div>
      ) : null}

      {errorMsg ? (
        <p role="alert" className={css.error} style={{ marginBottom: 10 }}>
          {errorMsg}
        </p>
      ) : null}

      {statusMsg ? (
        <p role="status" className={css.meta} style={{ marginBottom: 10, color: 'var(--accent)' }}>
          {statusMsg}
        </p>
      ) : null}

      {/* Pending "Update Context?" Diffs */}
      <div style={{ marginBottom: 16 }}>
        <h3 style={{ fontSize: 13, fontWeight: 600, margin: '0 0 8px' }}>
          Pending &ldquo;Update Context?&rdquo; diffs
        </h3>
        {loading ? (
          <p className={css.meta}>Loading…</p>
        ) : diffs.length === 0 ? (
          <p className={css.meta} data-testid="no-pending-context-diffs">
            No pending context diffs waiting for approval.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {diffs.map((item) => {
              const busy = busyProposalId === item.proposal.id
              const scopeLabel = item.diff.department_key
                ? `${item.diff.workspace_key} / ${item.diff.department_key}`
                : item.diff.workspace_key
              return (
                <div
                  key={item.proposal.id}
                  data-testid={`context-diff-card-${item.proposal.id}`}
                  style={{
                    border: '1px solid var(--hairline)',
                    borderRadius: 8,
                    padding: '10px 12px',
                    background: 'var(--surface-2, rgba(0,0,0,0.015))',
                  }}
                >
                  <div className={css.rowBetween} style={{ marginBottom: 6 }}>
                    <div>
                      <strong style={{ fontSize: 13 }}>{item.diff.title}</strong>
                      <span className={css.badge} style={{ marginLeft: 8 }}>
                        {item.diff.target_kind === 'department' ? 'Department' : 'Workspace'} · {scopeLabel}
                      </span>
                    </div>
                  </div>
                  <p className={css.meta} style={{ margin: '0 0 8px' }}>
                    {item.diff.rationale}
                  </p>
                  <div
                    aria-label="Context line diff"
                    style={{
                      fontFamily: 'var(--mono, monospace)',
                      fontSize: 12,
                      borderRadius: 6,
                      border: '1px solid var(--hairline)',
                      overflow: 'hidden',
                      marginBottom: 10,
                    }}
                  >
                    {item.diff.removed_lines.map((line, idx) => (
                      <div
                        key={`rem-${idx}`}
                        data-diff-line="removed"
                        style={{
                          padding: '4px 8px',
                          background: 'rgba(196, 62, 62, 0.1)',
                          color: 'var(--danger, #a12b2b)',
                          borderBottom: '1px solid var(--hairline)',
                        }}
                      >
                        - {line}
                      </div>
                    ))}
                    {item.diff.added_lines.map((line, idx) => (
                      <div
                        key={`add-${idx}`}
                        data-diff-line="added"
                        style={{
                          padding: '4px 8px',
                          background: 'rgba(34, 139, 84, 0.1)',
                          color: 'var(--ok, #1b6e42)',
                          borderBottom: '1px solid var(--hairline)',
                        }}
                      >
                        + {line}
                      </div>
                    ))}
                    {item.diff.removed_lines.length === 0
                    && item.diff.added_lines.length === 0
                    && item.diff.before_text !== item.diff.after_text ? (
                      <>
                        <div
                          data-diff-line="whitespace-before"
                          style={{
                            padding: '4px 8px',
                            background: 'rgba(196, 62, 62, 0.1)',
                            color: 'var(--danger, #a12b2b)',
                            borderBottom: '1px solid var(--hairline)',
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {`- ${item.diff.before_text}`}
                        </div>
                        <div
                          data-diff-line="whitespace-after"
                          style={{
                            padding: '4px 8px',
                            background: 'rgba(34, 139, 84, 0.1)',
                            color: 'var(--ok, #1b6e42)',
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {`+ ${item.diff.after_text}`}
                        </div>
                      </>
                    ) : null}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy}
                      data-testid={`approve-diff-${item.proposal.id}`}
                      onClick={() => void handleApproveAndApply(item)}
                    >
                      {busy
                        ? 'Applying…'
                        : item.proposal.state === 'approved'
                          ? 'Apply approved diff'
                          : 'Approve & apply'}
                    </button>
                    {item.proposal.state !== 'approved' ? (
                      <button
                        type="button"
                        className={css.ghostButton}
                        disabled={busy}
                        data-testid={`decline-diff-${item.proposal.id}`}
                        onClick={() => void handleDeclineDiff(item)}
                      >
                        Decline
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Department Overlays List */}
      <div style={{ marginBottom: 14 }}>
        <h3 style={{ fontSize: 13, fontWeight: 600, margin: '0 0 8px' }}>
          Department overlays
        </h3>
        {loading ? (
          <p className={css.meta}>Loading…</p>
        ) : overlays.length === 0 ? (
          <p className={css.meta}>No department overlays configured yet.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {overlays.map((overlay) => (
              <li
                key={`${overlay.workspace_key}/${overlay.department_key}`}
                data-testid={`dept-overlay-${overlay.workspace_key}-${overlay.department_key}`}
                style={{
                  border: '1px solid var(--hairline)',
                  borderRadius: 8,
                  padding: '8px 10px',
                }}
              >
                <div className={css.rowBetween} style={{ gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>{overlay.title}</strong>
                    <span className={css.badge} style={{ marginLeft: 8 }}>
                      {overlay.workspace_key} / {overlay.department_key}
                    </span>
                    <span className={css.meta} style={{ marginLeft: 8 }}>
                      {overlay.word_count} words
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className={css.ghostButton}
                      onClick={() => startEditOverlay(overlay)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className={css.ghostButton}
                      onClick={() => void handleDeleteOverlay(overlay)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {overlay.summary ? (
                  <p className={css.meta} style={{ margin: '6px 0 4px', whiteSpace: 'pre-wrap' }}>
                    {overlay.summary}
                  </p>
                ) : null}
                {overlay.pinned_facts.length > 0 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                    {overlay.pinned_facts.map((fact) => (
                      <span key={fact} className={css.badge}>
                        Pinned: {fact}
                      </span>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Create / Edit Overlay Form */}
      <form
        onSubmit={(e) => void handleSaveOverlay(e)}
        data-testid="dept-overlay-form"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          borderTop: '1px solid var(--hairline)',
          paddingTop: 12,
        }}
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            aria-label="Workspace key"
            placeholder="Workspace key (e.g. company)"
            value={workspaceKey}
            disabled={saving || editingKey !== null}
            onChange={(e) => setWorkspaceKey(e.target.value)}
            style={{
              flex: '1 1 140px',
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--hairline)',
              background: 'transparent',
              color: 'var(--text)',
              font: 'inherit',
              fontSize: 13,
            }}
          />
          <input
            type="text"
            aria-label="Department key"
            placeholder="Department key (e.g. accounts)"
            value={departmentKey}
            disabled={saving || editingKey !== null}
            onChange={(e) => setDepartmentKey(e.target.value)}
            style={{
              flex: '1 1 140px',
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--hairline)',
              background: 'transparent',
              color: 'var(--text)',
              font: 'inherit',
              fontSize: 13,
            }}
          />
        </div>
        <input
          type="text"
          aria-label="Overlay title"
          placeholder="Overlay title (e.g. Accounts & GST)"
          value={title}
          disabled={saving}
          onChange={(e) => setTitle(e.target.value)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid var(--hairline)',
            background: 'transparent',
            color: 'var(--text)',
            font: 'inherit',
            fontSize: 13,
          }}
        />
        <div>
          <textarea
            aria-label="Department context summary"
            placeholder="Operational summary (200-400 words max, no PII or patient data)"
            rows={3}
            value={summary}
            disabled={saving}
            onChange={(e) => setSummary(e.target.value)}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--hairline)',
              background: 'transparent',
              color: 'var(--text)',
              font: 'inherit',
              fontSize: 13,
              resize: 'vertical',
            }}
          />
          <span className={css.meta}>{wordCount} / 400 words</span>
        </div>
        <textarea
          aria-label="Pinned facts (one per line)"
          placeholder="Owner-locked pinned facts (one per line)"
          rows={2}
          value={pinnedFactsText}
          disabled={saving}
          onChange={(e) => setPinnedFactsText(e.target.value)}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid var(--hairline)',
            background: 'transparent',
            color: 'var(--text)',
            font: 'inherit',
            fontSize: 13,
            resize: 'vertical',
          }}
        />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="submit" className={css.button} disabled={saving} data-testid="save-dept-overlay-btn">
            {saving ? 'Saving…' : editingKey ? 'Update overlay' : 'Save overlay'}
          </button>
          {editingKey ? (
            <button type="button" className={css.ghostButton} onClick={resetForm}>
              Cancel edit
            </button>
          ) : null}
        </div>
      </form>
    </section>
  )
}
