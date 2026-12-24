// GB4 (V2-01, V2-02, V2-08, V2-36): Dense Gmail-style inline accordion Inbox with visual
// attachment thumbnails (.exe/.xlsm red quarantine lock), sticky drag-resizable collapsible
// right panel (preserving draft across collapse), 5-step Proposal Command Center, 1-click red
// Patient / Classified toggle wired to /api/v1/patient/*, keyboard triage, batch bar (zero
// batched Delete forever), race-safe 5s Undo toast (flushed on unmount), and quiet banners.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  Budgets,
  DecodeMismatch,
  FacetOption,
  MailSyncResult,
  NamBoxApi,
  Proposal,
  RecordView,
} from '../../api/contract'
import {
  isGmailTabKey,
  isReadOnlyMailTab,
  labelsOfMailRecord,
  tabOfMailRecord,
  type GmailTabKey,
} from '../../api/mailV2'
import { fetchVerifiedSendAs } from '../../api/workflows'
import { ApiError } from '../../api/errors'
import { useApi } from '../../app/ApiContext'
import { Link, useLocationSearch } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import {
  extractAttachments,
  formatBytes,
  ProposalCommandCenter,
  type PartialFailureStep,
  type ProposalDraftState,
  type SimilarMailRef,
} from '../../components/ProposalCenter'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { proposalSource } from './describe'
import { StudyPanel } from './StudyPanel'
import css from './Inbox.module.css'

/** Every page of mail, until the cursor runs out. A cursor seen twice stops the loop rather than spin. */
export async function loadMail(api: NamBoxApi): Promise<RecordView[]> {
  const rows: RecordView[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const result = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor })
    rows.push(...result.rows)
    cursor = result.next_cursor
    if (cursor !== null && seen.has(cursor)) throw new Error('The mail list repeated a page')
    if (cursor !== null) seen.add(cursor)
  } while (cursor)
  return rows
}

/** Loads untriaged Quick Capture notes (`kind: 'note'`, `record_kind === 'capture'`) for Inbox triage (V2-37). */
export async function loadCapturedNotes(api: NamBoxApi): Promise<RecordView[]> {
  try {
    const result = await api.queryRecords({ kinds: ['note'], limit: 50, cursor: null })
    return result.rows.filter(
      (r) =>
        !r.current.trashed
        && r.current.fields.record_kind === 'capture'
        && r.current.fields.inbox_state !== 'triaged',
    )
  } catch (err) {
    // Legacy stand-in fixtures without a registered 'note' kind fail safely to [];
    // propagate real server/network failures so Inbox can render an inline error + Retry.
    if (
      (err instanceof ApiError && err.code === 'unknown_kind')
      || (err instanceof Error && /unknown kind/i.test(err.message))
    ) {
      return []
    }
    throw err
  }
}

export const tagsOf = (m: RecordView): string[] =>
  Array.isArray(m.current.fields.workspace_tags) ? (m.current.fields.workspace_tags as string[]) : []
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function formatSyncSummary(res: MailSyncResult): string {
  const parts: string[] = []
  if (res.imported > 0) parts.push(`${res.imported} new`)
  if (res.changed > 0) parts.push(`${res.changed} updated`)
  if (res.held > 0) parts.push(`${res.held} held for review`)
  if (res.failed > 0) parts.push(`${res.failed} failed`)
  if ((res.conflicts ?? 0) > 0) parts.push(`${res.conflicts} deferred`)
  if ((res.triage_failed ?? 0) > 0) parts.push(`${res.triage_failed} triage incomplete`)
  if (parts.length === 0) return 'Inbox is up to date.'
  return `Synced: ${parts.join(', ')}.`
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable
}

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest('button, a, [role="button"], [role="menuitem"], [role="radio"]'))
}

function isMailPatientClassified(m: RecordView, localOverrides: Record<string, boolean>): boolean {
  if (m.id in localOverrides) return Boolean(localOverrides[m.id])
  return m.current.fields.sensitivity === 'phi' || m.current.fields.patient_classified === true
}

/**
 * Deterministic 64-bit hex digest (two 32-bit FNV-1a lanes) so batch and label idempotency
 * keys stay collision-free and strictly under the 200-char server limit (CR #45, CR #51).
 */
function shortKeyHash(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

function boundedKey(prefix: string, parts: readonly string[], nonce: number): string {
  const digest = shortKeyHash(parts.join('|'))
  return `${prefix}-${digest}-n${nonce}`.slice(0, 180)
}

interface PendingUndo {
  id: string
  mailIds: string[]
  label: string
  secondsLeft: number
  timerId: number
  tickId: number
  settled: boolean
  /** Returns IDs that succeeded so partial batch failures restore only unapproved mails (CR #47). */
  commit: () => Promise<{ succeededIds?: string[] } | void>
}

interface OwnerDecryptedContent {
  subject: string
  body: string
  sender: string
}

export interface InboxProps {
  activeTab?: GmailTabKey
  activeLabel?: string | null
}

const MIN_PANEL_WIDTH = 320
const MAX_PANEL_WIDTH = 680
const DEFAULT_PANEL_WIDTH = 440

export function Inbox({ activeTab: propTab, activeLabel: propLabel }: InboxProps = {}) {
  const api = useApi()
  const search = useLocationSearch()
  const params = new URLSearchParams(search)
  const rawTab = params.get('tab')
  const activeTab: GmailTabKey = propTab ?? (isGmailTabKey(rawTab) ? rawTab : 'primary')
  const activeLabel = propLabel !== undefined ? propLabel : (params.get('label') || null)
  const readOnlyTab = isReadOnlyMailTab(activeTab)

  const registry = useApiData((a) => a.getRegistry(), [])
  const mail = useApiData(loadMail, [])
  const captures = useApiData(loadCapturedNotes, [])
  const proposals = useApiData((a) => a.listProposals(), [])
  const [triagedCaptureIds, setTriagedCaptureIds] = useState<Set<string>>(() => new Set())
  const [expandedCaptureIds, setExpandedCaptureIds] = useState<Set<string>>(() => new Set())

  const [view, setView] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set())
  const [hiddenMailIds, setHiddenMailIds] = useState<Set<string>>(() => new Set())
  const [patientOverrides, setPatientOverrides] = useState<Record<string, boolean>>({})
  const [ownerDecryptedViews, setOwnerDecryptedViews] = useState<Record<string, OwnerDecryptedContent>>({})
  const [declassifyTarget, setDeclassifyTarget] = useState<RecordView | null>(null)
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [commitTrigger, setCommitTrigger] = useState(0)
  const [failedStep, setFailedStep] = useState<PartialFailureStep | null>(null)

  const [syncing, setSyncing] = useState(false)
  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)

  // Quiet dismissible banners (Decode Mismatch & Budget prompts)
  const [decodeMismatches, setDecodeMismatches] = useState<DecodeMismatch[]>([])
  const [budgets, setBudgets] = useState<Budgets | null>(null)
  const [decodeBannerDismissed, setDecodeBannerDismissed] = useState(false)
  const [budgetBannerDismissed, setBudgetBannerDismissed] = useState(false)

  // 5s Undo toast state with synchronous settled guard (Major #6)
  const [pendingUndo, setPendingUndo] = useState<PendingUndo | null>(null)
  const pendingUndoRef = useRef<PendingUndo | null>(null)
  const undoSeqRef = useRef(0)
  // CR #32: monotonic submission nonce so retries after a server refusal get a fresh key.
  const submitNonceRef = useRef(0)
  const splitterCleanupRef = useRef<(() => void) | null>(null)
  const mountedRef = useRef(true)
  const loadingPhiIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let alive = true
    void api.listDecodeMismatches().then((list) => {
      if (alive) setDecodeMismatches(list.filter((m) => m.state === 'open'))
    }).catch(() => { /* optional in stand-in/minimal configs */ })
    void api.getBudgets().then((b) => {
      if (alive) setBudgets(b)
    }).catch(() => { /* optional in stand-in/minimal configs */ })
    return () => { alive = false }
  }, [api])

  // CR #46 & Qodo #14: Flush any unsettled pending Undo action on unmount rather than silently discarding it.
  useEffect(() => {
    return () => {
      splitterCleanupRef.current?.()
      splitterCleanupRef.current = null
      const active = pendingUndoRef.current
      if (active && !active.settled) {
        active.settled = true
        window.clearTimeout(active.timerId)
        window.clearInterval(active.tickId)
        pendingUndoRef.current = null
        void active.commit().catch(() => { /* component unmounted */ })
      }
    }
  }, [])

  const tagOptions: FacetOption[] = useMemo(
    () => [...(registry.data?.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])]
      .sort((a, b) => a.position - b.position),
    [registry.data],
  )
  const labelOf = useCallback(
    (key: string) => tagOptions.find((o) => o.key === key)?.label ?? key,
    [tagOptions],
  )

  const all = useMemo(
    () => (mail.data ?? []).filter((m) => !m.current.trashed),
    [mail.data],
  )
  const byTabAndLabel = useMemo(
    () => all.filter((m) => {
      // CR #31: Hide pending/in-flight mails only on actionable tabs, never hiding them permanently in Bin/Spam.
      if (!readOnlyTab && hiddenMailIds.has(m.id)) return false
      if (tabOfMailRecord(m) !== activeTab) return false
      if (activeLabel) {
        const needle = activeLabel.toLowerCase()
        const matchesLabel = labelsOfMailRecord(m).some((l) => l.toLowerCase() === needle)
          || tagsOf(m).some((t) => t.toLowerCase() === needle)
        if (!matchesLabel) return false
      }
      return true
    }),
    [all, activeTab, activeLabel, hiddenMailIds, readOnlyTab],
  )
  const shown = useMemo(
    () => (view === null ? byTabAndLabel : byTabAndLabel.filter((m) => tagsOf(m).includes(view))),
    [byTabAndLabel, view],
  )
  const current = shown.find((m) => m.id === selected) ?? null

  // CR #41: Count only selected mails that are visible in the current filter.
  const visibleCheckedMails = useMemo(
    () => shown.filter((m) => checkedIds.has(m.id)),
    [shown, checkedIds],
  )

  // CR #42: Load owner-decrypted subject/sender/body via GET /api/v1/patient/:id/view for ALL visible/selected PHI rows.
  const phiIdsToLoad = useMemo(() => {
    const ids: string[] = []
    for (const m of shown) {
      if (isMailPatientClassified(m, patientOverrides) && !ownerDecryptedViews[m.id]) {
        ids.push(m.id)
      }
    }
    return ids
  }, [shown, patientOverrides, ownerDecryptedViews])

  useEffect(() => {
    if (phiIdsToLoad.length === 0 || typeof fetch !== 'function') return
    for (const id of phiIdsToLoad) {
      if (loadingPhiIdsRef.current.has(id)) continue
      const target = shown.find((m) => m.id === id)
      if (!target) continue
      loadingPhiIdsRef.current.add(id)
      void fetch(`/api/v1/patient/${encodeURIComponent(id)}/view`, {
        method: 'GET',
        credentials: 'same-origin',
      })
        .then(async (res) => {
          if (res.status === 401 && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
          }
          if (!res.ok || !mountedRef.current) return
          const data = (await res.json()) as {
            ownerVisible?: { subject?: string; body?: string; sender?: string }
          }
          if (mountedRef.current && data.ownerVisible) {
            setOwnerDecryptedViews((prev) => ({
              ...prev,
              [id]: {
                subject: data.ownerVisible?.subject ?? text(target.current.fields.title),
                body: data.ownerVisible?.body ?? target.current.body,
                sender: data.ownerVisible?.sender ?? text(target.current.fields.sender),
              },
            }))
          }
        })
        .catch(() => { /* optional in stand-in/offline mode */ })
        .finally(() => {
          loadingPhiIdsRef.current.delete(id)
        })
    }
  }, [phiIdsToLoad, shown])

  const settleAndCommit = useCallback((entry: PendingUndo) => {
    if (entry.settled) return
    entry.settled = true
    window.clearTimeout(entry.timerId)
    window.clearInterval(entry.tickId)
    if (pendingUndoRef.current?.id === entry.id) {
      pendingUndoRef.current = null
    }
    if (mountedRef.current) {
      setPendingUndo((prev) => (prev && prev.id === entry.id ? null : prev))
    }
    // Keep committed binned/archived IDs in hiddenMailIds on actionable tabs so mail never flashes
    // back into Inbox while the background runner moves it (readOnlyTab still displays them in Bin).
    void entry.commit()
      .catch((err) => {
        // CR #47: Surface error and restore only mails that did NOT succeed.
        if (!mountedRef.current) return
        const succeeded = (err as { succeededIds?: string[] } | null)?.succeededIds ?? []
        const succeededSet = new Set(succeeded)
        setHiddenMailIds((prev) => {
          const next = new Set(prev)
          for (const id of entry.mailIds) {
            if (!succeededSet.has(id)) next.delete(id)
          }
          return next
        })
        setSyncError(err instanceof Error && err.message ? err.message : 'Action failed after undo window.')
      })
  }, [])

  const scheduleUndoableAction = useCallback((
    mailIds: string[],
    label: string,
    commit: () => Promise<{ succeededIds?: string[] } | void>,
  ) => {
    const previous = pendingUndoRef.current
    if (previous) {
      settleAndCommit(previous)
    }

    setHiddenMailIds((prev) => {
      const next = new Set(prev)
      for (const id of mailIds) next.add(id)
      return next
    })
    setCheckedIds((prev) => {
      const next = new Set(prev)
      for (const id of mailIds) next.delete(id)
      return next
    })

    undoSeqRef.current += 1
    const undoId = `undo-${undoSeqRef.current}`
    const entry: PendingUndo = {
      id: undoId,
      mailIds,
      label,
      secondsLeft: 5,
      timerId: 0,
      tickId: 0,
      settled: false,
      commit,
    }

    entry.tickId = window.setInterval(() => {
      if (entry.settled || !mountedRef.current) return
      setPendingUndo((prev) => (prev && prev.id === undoId
        ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) }
        : prev))
    }, 1000)

    entry.timerId = window.setTimeout(() => {
      settleAndCommit(entry)
    }, 5000)

    pendingUndoRef.current = entry
    setPendingUndo(entry)
  }, [settleAndCommit])

  const handleUndo = useCallback(() => {
    const active = pendingUndoRef.current
    if (!active || active.settled) return
    active.settled = true
    window.clearTimeout(active.timerId)
    window.clearInterval(active.tickId)
    pendingUndoRef.current = null
    setPendingUndo(null)
    setHiddenMailIds((prev) => {
      const next = new Set(prev)
      for (const id of active.mailIds) next.delete(id)
      return next
    })
  }, [])

  // CR #36: Upsert learned rule (edit existing rule for sender if present, else create) inside delayed commit.
  const upsertLearnedRule = useCallback(async (
    senderAddr: string,
    workspaces: string[],
    action: 'keep' | 'archive' | 'trash',
    nonce: number,
  ) => {
    const trimmed = senderAddr.trim()
    if (!trimmed) return
    const existing = await api.listRules()
    const match = existing.find((r) =>
      r.when.sender?.trim().toLowerCase() === trimmed.toLowerCase()
      && !r.when.subject_has?.trim()
      && !r.when.recipient?.trim()
    )
    const key = boundedKey('gb4-rule', [trimmed.toLowerCase(), workspaces.join(','), action], nonce)
    if (match) {
      await api.editRule(match.id, { then: { add_tags: workspaces, action } }, key)
    } else {
      await api.createRule(
        {
          name: `Learned: ${trimmed}`,
          when: { sender: trimmed },
          then: { add_tags: workspaces, action },
        },
        key,
      )
    }
  }, [api])

  // CR #48 + Re-review Major #2: Send erase_content: true ONLY for Ignore & Bin (never when retaining mail).
  const handleIgnoreAndBin = useCallback((
    target: RecordView,
    opts?: { afterCommit?: () => Promise<void>; eraseContent?: boolean },
  ) => {
    const eraseContent = opts?.eraseContent ?? true
    const decrypted = ownerDecryptedViews[target.id]
    const title = decrypted?.subject || text(target.current.fields.title) || '(no subject)'
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    const key = boundedKey(eraseContent ? 'gb4-ignore-bin' : 'gb4-bin', [target.id, target.current.content_hash], nonce)
    scheduleUndoableAction(
      [target.id],
      eraseContent
        ? `Ignored & moved "${title}" to Bin (30d · zero body retained)`
        : `Moved "${title}" to Bin (30d)`,
      async () => {
        const created = await api.createActionProposal(
          'mail.trash',
          eraseContent ? { mail_id: target.id, erase_content: true } : { mail_id: target.id },
          eraseContent
            ? 'Ignore & Bin (V2-18/V2-36): zero body/digest/PDF retained; content-free tombstone only.'
            : 'Move mail to Bin (30d) while keeping selected retention.',
          target.id,
          key,
        )
        await api.approveAction(created.id, created.action_hash, `${key}-ok`)
        if (opts?.afterCommit) await opts.afterCommit()
        mail.reload()
      },
    )
  }, [api, mail, ownerDecryptedViews, scheduleUndoableAction])

  const handleQuickArchive = useCallback((target: RecordView, afterCommit?: () => Promise<void>) => {
    const decrypted = ownerDecryptedViews[target.id]
    const title = decrypted?.subject || text(target.current.fields.title) || '(no subject)'
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    const key = boundedKey('gb4-archive', [target.id, target.current.content_hash], nonce)
    scheduleUndoableAction(
      [target.id],
      `Archived "${title}"`,
      async () => {
        const created = await api.createActionProposal(
          'mail.archive',
          { mail_id: target.id },
          'Owner keyboard/quick archive.',
          target.id,
          key,
        )
        await api.approveAction(created.id, created.action_hash, `${key}-ok`)
        if (afterCommit) await afterCommit()
        mail.reload()
      },
    )
  }, [api, mail, ownerDecryptedViews, scheduleUndoableAction])

  // Full 1->5 commit pipeline with retryStep support for targeted retry (CR #53, Qodo #19, CR re-review #5–#8).
  const runCommitPipeline = useCallback(async (
    target: RecordView,
    draft: ProposalDraftState,
    opts?: { advanceNext?: boolean; retryStep?: PartialFailureStep },
  ) => {
    setFailedStep(null)
    setSyncError(null)
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const retryStep = opts?.retryStep ?? null
    const startFrom = retryStep?.stepKey ?? null
    let skipping = startFrom !== null

    const shouldRun = (stepKey: string): boolean => {
      if (!skipping) return true
      if (stepKey === startFrom) {
        skipping = false
        return true
      }
      return false
    }

    const keyForStep = (stepKey: string, prefix: string, parts: string[]): string => {
      if (retryStep && retryStep.stepKey === stepKey && retryStep.retryableWithSameKey) {
        return retryStep.idempotencyKey
      }
      return boundedKey(prefix, parts, nonce)
    }

    // Step 2: Saved or Renamed non-quarantined PDF attachments -> approval-gated pdf.file proposals
    if (draft.retention !== 'ignore') {
      const attachments = extractAttachments(target)
      for (const att of attachments) {
        if (att.quarantined) continue
        const action = draft.attachmentActions[att.id]
        if (action !== 'save' && action !== 'rename') continue
        const stepKey = `pdf-${att.id}`
        if (!shouldRun(stepKey)) continue

        if (!att.sha256) {
          setFailedStep({
            mailId: target.id,
            stepKey,
            label: `File ${att.name}`,
            error: 'Attachment SHA-256 hash is not available yet — sync this mail before filing.',
            idempotencyKey: keyForStep(stepKey, 'gb4-pdf', [target.id, att.id, draft.filingFolder]),
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        // CR #50: password_protected=false MUST send full file_name; password_protected=true MUST send null.
        const resolvedName = att.passwordProtected
          ? null
          : (action === 'rename' ? draft.attachmentRenames[att.id]?.trim() : '') || att.name
        const fileKey = keyForStep(stepKey, 'gb4-pdf', [target.id, att.sha256, draft.filingFolder, draft.filingTarget, resolvedName ?? 'enc'])
        try {
          const created = await api.createActionProposal(
            'pdf.file',
            {
              mail_id: target.id,
              attachment_name: att.name,
              attachment_hash: att.sha256,
              folder: draft.filingFolder,
              naming: 'iso_date_content',
              file_name: resolvedName,
              password_protected: Boolean(att.passwordProtected),
              target: draft.filingTarget,
              workspace: draft.workspaces[0] || 'Personal',
            },
            `File attachment ${att.name} to ${draft.filingFolder}`,
            target.id,
            fileKey,
          )
          await api.approveAction(created.id, created.action_hash, `${fileKey}-ok`)
        } catch (err) {
          setFailedStep({
            mailId: target.id,
            stepKey,
            label: `File ${att.name}`,
            error: err instanceof Error ? err.message : 'Failed to file attachment',
            idempotencyKey: fileKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }
    }

    // Track current version across tagMail -> editRecord so remark never uses a stale version (CR #52).
    let activeVersionId = target.current.id
    let activeContentHash = target.current.content_hash

    // Step 3A: NamBox Workspace tags (refuse plaintext writes on Patient / Classified mail — CR #34, Qodo #17)
    const existingTags = tagsOf(target)
    const tagsChanged = draft.retention !== 'ignore'
      && (draft.workspaces.length !== existingTags.length
        || draft.workspaces.some((w) => !existingTags.includes(w)))
    const runTags = shouldRun('tags')

    if (runTags && tagsChanged) {
      const tagKey = keyForStep('tags', 'gb4-tags', [target.id, activeContentHash, draft.workspaces.join(',')])
      if (isPhi) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'tags',
          label: 'Update Workspaces',
          error: 'Patient / Classified mail is encrypted; declassify before editing plaintext workspace tags.',
          idempotencyKey: tagKey,
          draft,
          retryableWithSameKey: false,
        })
        return
      }
      try {
        const res = await api.tagMail(target.id, activeVersionId, activeContentHash, draft.workspaces, tagKey)
        activeVersionId = res.version.id
        activeContentHash = res.version.content_hash
      } catch (err) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'tags',
          label: 'Update Workspaces',
          error: err instanceof Error ? err.message : 'Failed to update workspaces',
          idempotencyKey: tagKey,
          draft,
          retryableWithSameKey: !(err instanceof ApiError),
        })
        return
      }
    }

    // Step 3B: Gmail labels — add newly selected labels AND remove deselected labels (Qodo #07, CR #35, CR #51)
    if (draft.retention !== 'ignore') {
      const existingGmailLabels = labelsOfMailRecord(target)
      for (const lbl of draft.gmailLabels) {
        const stepKey = `label-add-${shortKeyHash(lbl)}`
        const runAdd = shouldRun(stepKey)
        if (!runAdd || existingGmailLabels.includes(lbl)) continue
        const lblKey = keyForStep(stepKey, 'gb4-ladd', [target.id, lbl])
        try {
          const created = await api.createActionProposal(
            'mail.label_add',
            { mail_id: target.id, label: lbl },
            `Add Gmail label "${lbl}"`,
            target.id,
            lblKey,
          )
          await api.approveAction(created.id, created.action_hash, `${lblKey}-ok`)
        } catch (err) {
          setFailedStep({
            mailId: target.id,
            stepKey,
            label: `Add Gmail label ${lbl}`,
            error: err instanceof Error ? err.message : 'Failed to add Gmail label',
            idempotencyKey: lblKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }
      for (const lbl of existingGmailLabels) {
        const stepKey = `label-rem-${shortKeyHash(lbl)}`
        const runRem = shouldRun(stepKey)
        if (!runRem || draft.gmailLabels.includes(lbl)) continue
        const lblKey = keyForStep(stepKey, 'gb4-lrem', [target.id, lbl])
        try {
          const created = await api.createActionProposal(
            'mail.label_remove',
            { mail_id: target.id, label: lbl },
            `Remove Gmail label "${lbl}"`,
            target.id,
            lblKey,
          )
          await api.approveAction(created.id, created.action_hash, `${lblKey}-ok`)
        } catch (err) {
          setFailedStep({
            mailId: target.id,
            stepKey,
            label: `Remove Gmail label ${lbl}`,
            error: err instanceof Error ? err.message : 'Failed to remove Gmail label',
            idempotencyKey: lblKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }
    }

    // Step 4 / Internal Remark: save against current version & report failure; refuse plaintext writes on PHI (CR #34, CR #52)
    const runRemark = shouldRun('remark')
    if (runRemark && draft.retention !== 'ignore' && draft.internalRemark.trim()) {
      const remarkKey = keyForStep('remark', 'gb4-remark', [target.id, activeContentHash, draft.internalRemark.trim()])
      if (isPhi) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'remark',
          label: 'Save Internal Remark',
          error: 'Patient / Classified mail is encrypted; declassify before writing a plaintext remark.',
          idempotencyKey: remarkKey,
          draft,
          retryableWithSameKey: false,
        })
        return
      }
      const updatedBody = target.current.body
        ? `${target.current.body}\n\n[Remark] ${draft.internalRemark.trim()}`
        : `[Remark] ${draft.internalRemark.trim()}`
      try {
        const nextVer = await api.editRecord(
          target.id,
          activeVersionId,
          activeContentHash,
          { body: { op: 'replace', text: updatedBody } },
          remarkKey,
        )
        activeVersionId = nextVer.id
        activeContentHash = nextVer.content_hash
      } catch (err) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'remark',
          label: 'Save Internal Remark',
          error: err instanceof Error ? err.message : 'Failed to save internal remark',
          idempotencyKey: remarkKey,
          draft,
          retryableWithSameKey: !(err instanceof ApiError),
        })
        return
      }
    }

    // Step 5B: Reply / Draft follow-up -> approval-gated mail.save_draft proposal (CR #49, Critical #1, CWE-312 PHI guard)
    const runReplyDraft = shouldRun('reply-draft')
    if (
      runReplyDraft
      && (draft.followUps.includes('reply_all') || draft.followUps.includes('draft'))
      && draft.replyText.trim()
    ) {
      const draftKey = keyForStep('reply-draft', 'gb4-draft', [target.id, draft.replyText.trim()])
      if (isPhi) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'reply-draft',
          label: 'Save Reply Draft',
          error: 'Patient / Classified mail cannot create plaintext reply drafts.',
          idempotencyKey: draftKey,
          draft,
          retryableWithSameKey: false,
        })
        return
      }
      const decrypted = ownerDecryptedViews[target.id]
      const rawSender = decrypted?.sender || text(target.current.fields.sender)
      const recipientEmail = rawSender.match(/<([^>]+)>/)?.[1]?.trim() ?? rawSender.trim()
      const subjectTitle = decrypted?.subject || text(target.current.fields.title) || '(no subject)'
      try {
        const identities = await fetchVerifiedSendAs()
        const primaryWs = (draft.workspaces[0] ?? '').toLowerCase()
        const matched = identities.find((id) => id.verified && id.workspace.toLowerCase() === primaryWs)
          ?? identities.find((id) => id.verified)
        const fromAddress = matched?.address?.trim() ?? ''
        if (!fromAddress) {
          setFailedStep({
            mailId: target.id,
            stepKey: 'reply-draft',
            label: 'Save Reply Draft',
            error: 'No verified send-as address is configured for this workspace.',
            idempotencyKey: draftKey,
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        if (!recipientEmail || !recipientEmail.includes('@')) {
          setFailedStep({
            mailId: target.id,
            stepKey: 'reply-draft',
            label: 'Save Reply Draft',
            error: 'Cannot save reply draft: a valid recipient address is required.',
            idempotencyKey: draftKey,
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        await api.createActionProposal(
          'mail.save_draft',
          {
            mail_id: target.id,
            from_address: fromAddress,
            to: [recipientEmail],
            subject: `Re: ${subjectTitle}`,
            body: draft.replyText.trim(),
          },
          'Save approval-gated reply draft from Proposal Command Center.',
          target.id,
          draftKey,
        )
      } catch (err) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'reply-draft',
          label: 'Save Reply Draft',
          error: err instanceof Error ? err.message : 'Failed to create reply draft proposal',
          idempotencyKey: draftKey,
          draft,
          retryableWithSameKey: !(err instanceof ApiError),
        })
        return
      }
    }

    // Step 5A: Gmail disposition + CR #36 learned rule inside delayed commit callback
    // CWE-212: Ignore mode promises zero body retained, so enforce Bin disposition when retention === 'ignore'.
    const senderAddr = ownerDecryptedViews[target.id]?.sender || text(target.current.fields.sender)
    const effectiveDisposition = draft.retention === 'ignore'
      ? 'bin'
      : (draft.disposition === 'keep' && draft.removeInbox ? 'archive' : draft.disposition)
    const ruleActionMap: Record<'keep' | 'archive' | 'bin', 'keep' | 'archive' | 'trash'> = {
      keep: 'keep',
      archive: 'archive',
      bin: 'trash',
    }

    if (effectiveDisposition === 'spam') {
      setSyncError('Report Spam is not available yet — use Bin (30d) instead.')
      return
    }

    const learnAfter = draft.learnRule && senderAddr
      ? () => upsertLearnedRule(senderAddr, draft.workspaces, ruleActionMap[effectiveDisposition], nonce)
      : undefined

    if (effectiveDisposition === 'bin') {
      handleIgnoreAndBin(target, {
        ...(learnAfter ? { afterCommit: learnAfter } : {}),
        eraseContent: draft.retention === 'ignore',
      })
    } else if (effectiveDisposition === 'archive') {
      handleQuickArchive(target, learnAfter)
    } else if (learnAfter) {
      try {
        await learnAfter()
      } catch (err) {
        setSyncError(err instanceof Error ? err.message : 'Failed to save learned rule.')
      }
    }

    if (opts?.advanceNext) {
      const idx = shown.findIndex((m) => m.id === target.id)
      const next = shown[idx + 1] ?? shown[idx - 1] ?? null
      setSelected(next?.id ?? null)
      setExpandedId(next?.id ?? null)
    }
  }, [api, handleIgnoreAndBin, handleQuickArchive, ownerDecryptedViews, patientOverrides, shown, upsertLearnedRule])

  const handleCommitPipeline = useCallback(
    (target: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) =>
      runCommitPipeline(target, draft, opts),
    [runCommitPipeline],
  )

  // CR #53 + Qodo #19: Retry ONLY the failed step on the exact mail & draft that failed.
  const handleRetryFailedStep = useCallback(async (step: PartialFailureStep) => {
    const target = (mail.data ?? []).find((m) => m.id === step.mailId)
    if (!target) {
      setFailedStep(null)
      return
    }
    await runCommitPipeline(target, step.draft, { retryStep: step })
  }, [mail.data, runCommitPipeline])

  // CR #38: Catch and report failed Delete forever instead of failing silently.
  const handleDeleteForever = useCallback(async (target: RecordView) => {
    setSyncError(null)
    submitNonceRef.current += 1
    const key = boundedKey('gb4-del-forever', [target.id, target.current.content_hash], submitNonceRef.current)
    try {
      const created = await api.createActionProposal(
        'mail.delete_forever',
        { mail_id: target.id },
        'Owner explicit single-item Delete forever confirmation (V2-36).',
        target.id,
        key,
      )
      await api.approveAction(created.id, created.action_hash, `${key}-ok`)
      setHiddenMailIds((prev) => new Set(prev).add(target.id))
      mail.reload()
    } catch (err) {
      setSyncError(err instanceof Error && err.message ? err.message : 'Could not delete mail permanently.')
    }
  }, [api, mail])

  // CR #39 + Qodo #09 + CR #45: Apply the actual selected disposition to ALL similar mails with bounded keys.
  const handleApplySimilar = useCallback(async (refs: SimilarMailRef[], draft: ProposalDraftState) => {
    const ids = refs.map((r) => r.id).sort()
    if (ids.length === 0) return
    if (draft.disposition === 'spam') {
      setSyncError('Report Spam is not available yet — use Bin (30d) instead.')
      return
    }
    if (draft.disposition === 'keep') {
      setSyncNotice(`Kept ${ids.length} similar mail(s) in Inbox.`)
      return
    }
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    const sortedParts = [...refs]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => `${r.id}:${r.contentHash.slice(0, 8)}`)

    if (draft.disposition === 'bin') {
      const key = boundedKey('gb4-sim-bin', sortedParts, nonce)
      scheduleUndoableAction(
        ids,
        `Moved ${ids.length} similar mail(s) to Bin (30d)`,
        async () => {
          const created = await api.createActionProposal(
            'mail.trash_batch',
            { mail_ids: ids },
            `Apply Bin to ${ids.length} similar (single-workspace batch).`,
            null,
            key,
          )
          await api.approveAction(created.id, created.action_hash, `${key}-ok`)
          mail.reload()
        },
      )
      return
    }

    // Archive disposition: create & approve mail.archive per ID, tracking succeeded IDs for partial failure recovery.
    scheduleUndoableAction(
      ids,
      `Archived ${ids.length} similar mail(s)`,
      async () => {
        const succeededIds: string[] = []
        for (const r of refs) {
          const key = boundedKey('gb4-sim-arch', [r.id, r.contentHash], nonce)
          try {
            const created = await api.createActionProposal(
              'mail.archive',
              { mail_id: r.id },
              `Apply Archive to similar mail (${r.workspace || 'no workspace'}).`,
              r.id,
              key,
            )
            await api.approveAction(created.id, created.action_hash, `${key}-ok`)
            succeededIds.push(r.id)
          } catch (err) {
            const wrapped = err instanceof Error ? err : new Error('Failed to archive similar mail')
            ;(wrapped as Error & { succeededIds?: string[] }).succeededIds = succeededIds
            throw wrapped
          }
        }
        mail.reload()
      },
    )
  }, [api, mail, scheduleUndoableAction])

  const handleBatchArchive = useCallback(() => {
    if (visibleCheckedMails.length === 0) return
    const selectedMails = [...visibleCheckedMails]
    const ids = selectedMails.map((m) => m.id).sort()
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    scheduleUndoableAction(ids, `Archived ${ids.length} selected mail(s)`, async () => {
      const succeededIds: string[] = []
      for (const m of selectedMails) {
        const key = boundedKey('gb4-barch', [m.id, m.current.content_hash], nonce)
        try {
          const created = await api.createActionProposal('mail.archive', { mail_id: m.id }, 'Batch archive.', m.id, key)
          await api.approveAction(created.id, created.action_hash, `${key}-ok`)
          succeededIds.push(m.id)
        } catch (err) {
          const wrapped = err instanceof Error ? err : new Error('Failed to archive selected mail')
          ;(wrapped as Error & { succeededIds?: string[] }).succeededIds = succeededIds
          throw wrapped
        }
      }
      mail.reload()
    })
  }, [api, mail, scheduleUndoableAction, visibleCheckedMails])

  const handleBatchBin = useCallback(() => {
    if (visibleCheckedMails.length === 0) return
    const selectedMails = [...visibleCheckedMails]
    const ids = selectedMails.map((m) => m.id).sort()
    submitNonceRef.current += 1
    const key = boundedKey(
      'gb4-bbin',
      selectedMails.sort((a, b) => a.id.localeCompare(b.id)).map((m) => `${m.id}:${m.current.content_hash.slice(0, 8)}`),
      submitNonceRef.current,
    )
    scheduleUndoableAction(ids, `Moved ${ids.length} selected mail(s) to Bin (30d)`, async () => {
      const created = await api.createActionProposal(
        'mail.trash_batch',
        { mail_ids: ids },
        'Batch move to Bin (30d safety net).',
        null,
        key,
      )
      await api.approveAction(created.id, created.action_hash, `${key}-ok`)
      mail.reload()
    })
  }, [api, mail, scheduleUndoableAction, visibleCheckedMails])

  // Fail-closed Patient / Classified toggle wired to POST /api/v1/patient/:recordId/toggle.
  const executePatientToggle = useCallback(async (
    target: RecordView,
    nextState: boolean,
    confirmDeclassify = false,
  ) => {
    submitNonceRef.current += 1
    const idempotencyKey = boundedKey(
      `gb4-pat-${nextState ? 'on' : 'off'}`,
      [target.id, target.current.content_hash],
      submitNonceRef.current,
    )
    setSyncError(null)
    try {
      if (typeof fetch !== 'function') {
        setSyncError('Could not update Patient / Classified status.')
        return
      }
      const res = await fetch(`/api/v1/patient/${encodeURIComponent(target.id)}/toggle`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({
          classified: nextState,
          ...(confirmDeclassify ? { confirm_declassify: true } : {}),
        }),
      })
      if (res.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
      }
      if (res.ok) {
        const data = (await res.json()) as {
          view?: { ownerVisible?: { subject?: string; body?: string; sender?: string } }
        }
        setPatientOverrides((prev) => ({ ...prev, [target.id]: nextState }))
        if (nextState && data.view?.ownerVisible) {
          setOwnerDecryptedViews((prev) => ({
            ...prev,
            [target.id]: {
              subject: data.view?.ownerVisible?.subject ?? text(target.current.fields.title),
              body: data.view?.ownerVisible?.body ?? target.current.body,
              sender: data.view?.ownerVisible?.sender ?? text(target.current.fields.sender),
            },
          }))
        }
        mail.reload()
        return
      }
      setSyncError('Could not update Patient / Classified status.')
    } catch {
      setSyncError('Could not update Patient / Classified status.')
    }
  }, [mail])

  const handleTogglePatient = useCallback((target: RecordView, nextState: boolean) => {
    if (!nextState) {
      setDeclassifyTarget(target)
      return
    }
    void executePatientToggle(target, true, false)
  }, [executePatientToggle])

  // Keyboard triage (V2-08): J / K / Enter / E / # / Cmd+Enter (! disabled until mail.spam exists — CR #37)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (isEditableTarget(e.target)) return
      if (document.querySelector('[role="dialog"]')) return
      if (shown.length === 0) return

      const idx = shown.findIndex((m) => m.id === selected)
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && current && !readOnlyTab) {
        e.preventDefault()
        setCommitTrigger((n) => n + 1)
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault()
        const next = shown[Math.min(shown.length - 1, idx + 1)]
        if (next) setSelected(next.id)
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const prev = shown[Math.max(0, idx <= 0 ? 0 : idx - 1)]
        if (prev) setSelected(prev.id)
      } else if (e.key === 'Enter' && current && !isInteractiveControlTarget(e.target)) {
        e.preventDefault()
        setExpandedId((prev) => (prev === current.id ? null : current.id))
      } else if (e.key === 'e' && current && !readOnlyTab) {
        e.preventDefault()
        handleQuickArchive(current)
      } else if (e.key === '#' && current && !readOnlyTab) {
        e.preventDefault()
        handleIgnoreAndBin(current)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [current, handleIgnoreAndBin, handleQuickArchive, readOnlyTab, selected, shown])

  // Drag-resizable splitter handler with unmount cleanup (V2-02, Minor #8)
  function startSplitterDrag(startEvent: React.MouseEvent<HTMLDivElement>) {
    startEvent.preventDefault()
    splitterCleanupRef.current?.()
    const startX = startEvent.clientX
    const startWidth = panelWidth
    function onMove(moveEvent: MouseEvent) {
      const delta = startX - moveEvent.clientX
      setPanelWidth(Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, startWidth + delta)))
    }
    function cleanupDrag() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', cleanupDrag)
      if (splitterCleanupRef.current === cleanupDrag) {
        splitterCleanupRef.current = null
      }
    }
    splitterCleanupRef.current = cleanupDrag
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', cleanupDrag)
  }

  async function handleRefresh() {
    if (syncing) return
    setSyncing(true)
    setSyncError(null)
    setSyncNotice(null)
    try {
      const result = await api.syncMail()
      setSyncNotice(formatSyncSummary(result))
    } catch (err) {
      setSyncError(err instanceof Error && err.message ? err.message : 'Could not refresh mail right now.')
    } finally {
      mail.reload()
      proposals.reload()
      setSyncing(false)
    }
  }

  // CR #40 + Qodo #20: Strict single-workspace match for Apply to N similar.
  const similarForCurrent: SimilarMailRef[] = useMemo(() => {
    if (!current) return []
    const currentSender = text(current.current.fields.sender).toLowerCase()
    if (!currentSender) return []
    const currentTags = tagsOf(current)
    if (currentTags.length > 1) return []
    const currentWs = currentTags[0] ?? ''
    return shown
      .filter((m) => {
        if (m.id === current.id) return false
        if (text(m.current.fields.sender).toLowerCase() !== currentSender) return false
        const mTags = tagsOf(m)
        if (currentWs === '') return mTags.length === 0
        return mTags.length === 1 && mTags[0] === currentWs
      })
      .map((m) => ({
        id: m.id,
        versionId: m.current.id,
        contentHash: m.current.content_hash,
        workspace: currentWs,
        title: text(m.current.fields.title) || '(no subject)',
      }))
  }, [current, shown])

  const openBudgetQuestions = budgets?.questions ?? []

  return (
    <div role="tabpanel" id="nambox-inbox-tabpanel" aria-labelledby={`nambox-mail-tab-${activeTab}`}>
      <ScreenHeader
        eyebrow="INBOX"
        title="Inbox"
        right={(
          <button
            type="button"
            className={css.button}
            disabled={syncing}
            onClick={() => void handleRefresh()}
          >
            {syncing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      />

      {syncNotice ? <p role="status" className={css.note}>{syncNotice}</p> : null}
      {syncError ? <p role="alert" className={css.error}>{syncError}</p> : null}

      {/* Quiet dismissible Inbox banners (Decode Mismatch & Budget prompts) */}
      {(decodeMismatches.length > 0 && !decodeBannerDismissed) || (openBudgetQuestions.length > 0 && !budgetBannerDismissed) ? (
        <div className={css.banners}>
          {decodeMismatches.length > 0 && !decodeBannerDismissed ? (
            <div className={css.banner} role="note" data-testid="banner-decode-mismatch">
              <span>
                Codebook decode mismatch ({decodeMismatches.length} open) — review before next AI draft.
              </span>
              <button
                type="button"
                className={css.bannerDismiss}
                aria-label="Dismiss decode mismatch banner"
                onClick={() => setDecodeBannerDismissed(true)}
              >
                ×
              </button>
            </div>
          ) : null}
          {openBudgetQuestions.length > 0 && !budgetBannerDismissed ? (
            <div className={css.banner} role="note" data-testid="banner-budget-prompt">
              <span>
                AI budget prompt waiting ({openBudgetQuestions.map((q) => q.budget).join(', ')}) — paused until answered in Settings.
              </span>
              <button
                type="button"
                className={css.bannerDismiss}
                aria-label="Dismiss budget prompt banner"
                onClick={() => setBudgetBannerDismissed(true)}
              >
                ×
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {(() => {
        const visibleCaptures = (captures.data ?? []).filter((cap) => !triagedCaptureIds.has(cap.id))
        if (!captures.error && visibleCaptures.length === 0) return null
        return (
          <section
            className={css.banners}
            aria-label="Quick Captures"
            data-testid="inbox-captures-section"
          >
            {captures.error ? (
              <div className={css.banner} role="alert" data-testid="inbox-captures-error">
                <span>
                  Could not load Quick Captures:{' '}
                  {captures.error instanceof Error ? captures.error.message : 'Unexpected error'}
                </span>
                <button
                  type="button"
                  className={css.button}
                  onClick={() => captures.reload()}
                >
                  Retry
                </button>
              </div>
            ) : null}
            {visibleCaptures.map((cap) => {
              const capTitle = text(cap.current.fields.title) || 'Quick Capture'
              const capSource = text(cap.current.fields.source_channel) === 'iphone_shortcut'
                ? 'iPhone Shortcut'
                : 'Quick Capture'
              const capUrl = text(cap.current.fields.url)
              const hasDistinctBody = Boolean(cap.current.body && cap.current.body !== capTitle)
              const isLongBody = hasDistinctBody && cap.current.body.length > 120
              const isExpanded = expandedCaptureIds.has(cap.id)
              return (
                <div key={cap.id} className={css.banner} data-testid={`inbox-capture-${cap.id}`}>
                  <span>
                    <strong>{capTitle}</strong> ({capSource})
                    {hasDistinctBody
                      ? ` — ${isLongBody && !isExpanded ? `${cap.current.body.slice(0, 120)}…` : cap.current.body}`
                      : ''}
                    {isLongBody ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          className={css.button}
                          aria-expanded={isExpanded}
                          onClick={() => {
                            setExpandedCaptureIds((prev) => {
                              const next = new Set(prev)
                              if (next.has(cap.id)) next.delete(cap.id)
                              else next.add(cap.id)
                              return next
                            })
                          }}
                        >
                          {isExpanded ? 'Collapse' : 'Show full note'}
                        </button>
                      </>
                    ) : null}
                    {capUrl && /^https?:\/\//i.test(capUrl) ? (
                      <>
                        {' · '}
                        <a href={capUrl} target="_blank" rel="noreferrer noopener">
                          Link ↗
                        </a>
                      </>
                    ) : null}
                  </span>
                  <button
                    type="button"
                    className={css.button}
                    onClick={() => {
                      void api
                        .editRecord(
                          cap.id,
                          cap.current.id,
                          cap.current.content_hash,
                          { set: { inbox_state: 'triaged' } },
                          boundedKey('cap-triage', [cap.id, cap.current.id], 1),
                        )
                        .then(() => {
                          setTriagedCaptureIds((prev) => new Set(prev).add(cap.id))
                          captures.reload()
                        })
                        .catch(() => {
                          setSyncError('Could not mark capture as triaged.')
                        })
                    }}
                  >
                    Mark Triaged
                  </button>
                </div>
              )
            })}
          </section>
        )
      })()}

      <div className={css.views} role="group" aria-label="Views">
        <button type="button" className={css.view} aria-pressed={view === null} onClick={() => setView(null)}>
          All workspaces
        </button>
        {tagOptions.map((o) => (
          <button
            key={`workspace-${o.key}`}
            type="button"
            className={css.view}
            aria-pressed={view === o.key}
            onClick={() => setView(o.key)}
          >
            {o.label}
          </button>
        ))}
      </div>

      {/* Batch bar: visible count only (CR #41), Archive & Bin (30d) only — ZERO batched Delete forever */}
      {visibleCheckedMails.length > 0 && !readOnlyTab ? (
        <div className={css.batchBar} data-testid="inbox-batch-bar">
          <span><strong>{visibleCheckedMails.length}</strong> selected</span>
          <div className={css.batchActions}>
            <button type="button" className={css.button} style={{ marginTop: 0 }} onClick={handleBatchArchive}>
              Archive selected
            </button>
            <button type="button" className={css.button} style={{ marginTop: 0 }} onClick={handleBatchBin}>
              Bin selected (30d)
            </button>
            <button type="button" className={css.button} style={{ marginTop: 0 }} onClick={() => setCheckedIds(new Set())}>
              Clear
            </button>
          </div>
        </div>
      ) : null}

      {mail.status === 'error' ? <p role="alert" className={css.error}>The mail could not load.</p> : null}
      {mail.status === 'ready' && shown.length === 0 ? (
        <p className={css.note}>
          {view !== null
            ? `No mail in ${labelOf(view)}.`
            : activeLabel
              ? `No mail labeled ${activeLabel}.`
              : activeTab !== 'primary'
                ? `No mail in ${activeTab}.`
                : 'No mail yet.'}
        </p>
      ) : null}

      <div className={css.layout}>
        <div className={css.listCol}>
          <ul className={css.list} aria-label="Mail">
            {shown.map((m) => {
              const decrypted = ownerDecryptedViews[m.id]
              const title = decrypted?.subject || text(m.current.fields.title) || '(no subject)'
              const senderDisplay = decrypted?.sender || text(m.current.fields.sender)
              const bodyText = decrypted?.body ?? m.current.body
              const isSelected = m.id === current?.id
              const isExpanded = expandedId === m.id
              const isPhi = isMailPatientClassified(m, patientOverrides)
              const attachments = extractAttachments(m)
              const hasQuarantined = attachments.some((a) => a.quarantined)

              return (
                <li key={m.id} className={css.listItem}>
                  <div className={`${css.rowWrap} ${isSelected ? css.rowWrapActive : ''}`}>
                    {!readOnlyTab ? (
                      <input
                        type="checkbox"
                        className={css.rowCheckbox}
                        aria-label={`Select ${title}`}
                        checked={checkedIds.has(m.id)}
                        onChange={(e) => {
                          const checked = e.target.checked
                          setCheckedIds((prev) => {
                            const next = new Set(prev)
                            if (checked) next.add(m.id)
                            else next.delete(m.id)
                            return next
                          })
                        }}
                      />
                    ) : null}
                    <button
                      type="button"
                      className={css.row}
                      aria-current={isSelected}
                      aria-expanded={isExpanded}
                      onClick={() => {
                        setSelected(m.id)
                        setExpandedId((prev) => (prev === m.id ? null : m.id))
                      }}
                    >
                      <div className={css.title}>{title}</div>
                      <div className={css.meta}>
                        {senderDisplay}
                        {attachments.length > 0 ? ` · 📎 ${attachments.length}` : ''}
                        {hasQuarantined ? ' · 🔒 Quarantined' : ''}
                      </div>
                      {tagsOf(m).map((t) => <span key={t} className={css.tag}>{labelOf(t)}</span>)}
                      {isPhi ? <span className={css.phiTag}>Patient / Classified</span> : null}
                    </button>
                  </div>

                  {isExpanded ? (
                    <div className={css.accordionBody} data-testid={`accordion-body-${m.id}`}>
                      {isPhi ? (
                        <div className={css.phiOwnerBanner} data-testid={`phi-owner-banner-${m.id}`}>
                          🔒 Patient / Classified · Encrypted (owner only · external AI gets anonymous Codebook case question only)
                        </div>
                      ) : null}
                      <div>{bodyText || 'No preview text available for this message.'}</div>
                      {attachments.length > 0 ? (
                        <div className={css.thumbStrip} data-testid={`attachment-thumbnails-${m.id}`}>
                          {attachments.map((att) => (
                            <div
                              key={att.id}
                              className={`${css.thumbCard} ${att.quarantined ? css.thumbQuarantined : ''}`}
                              data-testid={`thumb-${att.name}`}
                            >
                              <div style={{ fontWeight: 600, wordBreak: 'break-word' }}>
                                {att.quarantined ? '🔒 ' : att.isPdf ? '📄 ' : '📎 '}
                                {att.name}
                              </div>
                              <div className={css.meta}>{formatBytes(att.sizeBytes)}</div>
                              {att.quarantined ? (
                                <span className={css.thumbLock} data-testid={`thumb-quarantine-${att.name}`}>
                                  🔒 Quarantined · Blocked
                                </span>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>

        {/* Sticky drag-resizable collapsible right panel (V2-02) — stays mounted when collapsed to preserve draft (CR #43) */}
        {current ? (
          <>
            {panelCollapsed ? (
              <div className={css.panelCollapsedCol}>
                <button
                  type="button"
                  className={css.button}
                  data-testid="inbox-panel-toggle"
                  onClick={() => setPanelCollapsed(false)}
                >
                  Expand panel
                </button>
              </div>
            ) : (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize panel"
                data-testid="inbox-splitter"
                className={css.splitter}
                onMouseDown={startSplitterDrag}
              />
            )}
            <div
              className={css.panelCol}
              style={{ width: `${panelWidth}px`, display: panelCollapsed ? 'none' : undefined }}
              hidden={panelCollapsed}
              data-testid="inbox-right-panel"
            >
              <MailPanel
                mail={current}
                ownerDecrypted={ownerDecryptedViews[current.id]}
                labelOf={labelOf}
                tagOptions={tagOptions}
                readOnlyTab={readOnlyTab}
                activeTab={activeTab}
                isPatientClassified={isMailPatientClassified(current, patientOverrides)}
                onTogglePatient={(next) => handleTogglePatient(current, next)}
                onCollapse={() => setPanelCollapsed(true)}
                onIgnoreAndBin={handleIgnoreAndBin}
                onCommit={handleCommitPipeline}
                onApplySimilar={handleApplySimilar}
                onDeleteForever={handleDeleteForever}
                similarMails={similarForCurrent}
                failedStep={failedStep}
                onRetryFailedStep={handleRetryFailedStep}
                commitTrigger={commitTrigger}
                suggestions={(proposals.data ?? []).filter((p) => p.items.some((i) => i.record_id === current.id))}
              />
            </div>
          </>
        ) : shown.length ? (
          <p className={css.note} style={{ marginLeft: 16 }}>Pick a mail to see its suggestions.</p>
        ) : null}
      </div>

      {/* Explicit confirmation modal before declassifying Patient / Classified mail (Critical #3) */}
      {declassifyTarget ? (
        <div
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: 16,
          }}
          role="dialog"
          aria-modal="true"
          aria-label="Confirm removing Patient / Classified protection"
          data-testid="declassify-confirm-modal"
        >
          <div style={{
            background: 'var(--bg, #fff)', border: '1px solid var(--hairline)',
            borderRadius: 10, padding: 16, maxWidth: 420, width: '100%',
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>Remove Patient / Classified protection?</h3>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)' }}>
              <strong>{ownerDecryptedViews[declassifyTarget.id]?.subject || text(declassifyTarget.current.fields.title) || '(no subject)'}</strong> will return to normal sensitivity.
              Confirm only if this message contains no patient or clinical information.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className={css.button} onClick={() => setDeclassifyTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className={`${css.button} ${css.primary}`}
                data-testid="confirm-declassify-btn"
                onClick={() => {
                  const target = declassifyTarget
                  setDeclassifyTarget(null)
                  void executePatientToggle(target, false, true)
                }}
              >
                Confirm declassify
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 5s Undo toast */}
      {pendingUndo ? (
        <div className={css.undoToast} role="region" aria-label="Undo recent action" data-testid="undo-toast">
          <span>
            {pendingUndo.label} ({pendingUndo.secondsLeft}s)
          </span>
          <button
            type="button"
            className={css.undoBtn}
            data-testid="undo-toast-btn"
            onClick={handleUndo}
          >
            Undo
          </button>
        </div>
      ) : null}
    </div>
  )
}

function MailPanel({
  mail,
  ownerDecrypted,
  labelOf,
  tagOptions,
  readOnlyTab,
  activeTab,
  isPatientClassified,
  onTogglePatient,
  onCollapse,
  onIgnoreAndBin,
  onCommit,
  onApplySimilar,
  onDeleteForever,
  similarMails,
  failedStep,
  onRetryFailedStep,
  commitTrigger,
  suggestions,
}: {
  mail: RecordView
  ownerDecrypted?: OwnerDecryptedContent | undefined
  labelOf: (k: string) => string
  tagOptions: FacetOption[]
  readOnlyTab: boolean
  activeTab: GmailTabKey
  isPatientClassified: boolean
  onTogglePatient: (next: boolean) => void
  onCollapse: () => void
  onIgnoreAndBin: (m: RecordView) => void | Promise<void>
  onCommit: (m: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) => void | Promise<void>
  onApplySimilar: (refs: SimilarMailRef[], draft: ProposalDraftState) => void | Promise<void>
  onDeleteForever: (m: RecordView) => void | Promise<void>
  similarMails: SimilarMailRef[]
  failedStep: PartialFailureStep | null
  onRetryFailedStep: (step: PartialFailureStep) => void | Promise<void>
  commitTrigger: number
  suggestions: Proposal[]
}) {
  const tags = tagsOf(mail)
  const restoreLabel = activeTab === 'bin' ? 'Restore to Inbox' : 'Not Spam'
  const panelTitle = ownerDecrypted?.subject || text(mail.current.fields.title) || '(no subject)'
  const panelSender = ownerDecrypted?.sender || text(mail.current.fields.sender)

  return (
    <section className={css.panel} aria-label="Selected mail">
      <div className={css.panelHeader}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>{panelTitle}</h2>
          <div className={css.meta}>{panelSender}</div>
          <div className={css.meta}>In: {tags.length ? tags.map(labelOf).join(', ') : 'All workspaces only'}</div>
        </div>
        <button
          type="button"
          className={css.button}
          style={{ marginTop: 0 }}
          data-testid="inbox-panel-toggle"
          onClick={onCollapse}
        >
          Collapse
        </button>
      </div>

      {readOnlyTab ? (
        <p role="status" className={css.note} data-testid="inbox-panel-readonly" style={{ marginTop: 12 }}>
          Read-only view. Actions stay disabled until you approve {restoreLabel}.
        </p>
      ) : (
        <>
          <button
            type="button"
            className={css.patientToggleBtn}
            aria-pressed={isPatientClassified}
            data-testid="patient-classified-toggle"
            onClick={() => onTogglePatient(!isPatientClassified)}
          >
            {isPatientClassified ? '🔒 Patient / Classified (Active)' : 'Mark Patient / Classified'}
          </button>

          {suggestions.map((p) => (
            <div key={p.id} className={css.card} style={{ marginTop: 12 }} data-testid="suggestion">
              <div className={css.cardLabel}>SUGGESTION</div>
              <div>{p.rationale}</div>
              <div className={css.source}>{proposalSource(p)}</div>
              <Link to="/approvals" className={css.button}>Decide in Approvals</Link>
            </div>
          ))}

          <div style={{ marginTop: 14 }}>
            <StudyPanel key={mail.id} mailId={mail.id} tagOptions={tagOptions} />
          </div>

          <ProposalCommandCenter
            mail={mail}
            tagOptions={tagOptions}
            similarMails={similarMails}
            isPatientClassified={isPatientClassified}
            onTogglePatient={onTogglePatient}
            onIgnoreAndBin={onIgnoreAndBin}
            onCommit={onCommit}
            onApplySimilar={onApplySimilar}
            onDeleteForever={onDeleteForever}
            failedStep={failedStep}
            onRetryFailedStep={onRetryFailedStep}
            commitTrigger={commitTrigger}
          />
        </>
      )}
    </section>
  )
}
