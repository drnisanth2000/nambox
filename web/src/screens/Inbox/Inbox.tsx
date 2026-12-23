// GB4 (V2-01, V2-02, V2-08, V2-36): Dense Gmail-style inline accordion Inbox with visual
// attachment thumbnails (.exe/.xlsm red quarantine lock), sticky drag-resizable collapsible
// right panel, 5-step Proposal Command Center, 1-click red Patient / Classified toggle wired
// to /api/v1/patient/*, keyboard triage (J/K/Enter/E/#/!/Cmd+Enter), batch bar (zero batched
// Delete forever), race-safe 5s Undo toast, and quiet dismissible Decode Mismatch & Budget banners.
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
import { StandInApi } from '../../api/standin/StandInApi'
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

function deterministicBatchKey(prefix: string, mails: RecordView[]): string {
  const parts = [...mails]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => `${m.id}:${m.current.content_hash.slice(0, 8)}`)
  return `${prefix}-${parts.join('_')}`
}

interface PendingUndo {
  id: string
  mailIds: string[]
  label: string
  secondsLeft: number
  timerId: number
  tickId: number
  settled: boolean
  commit: () => Promise<void>
}

interface OwnerDecryptedContent {
  subject: string
  body: string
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
  const proposals = useApiData((a) => a.listProposals(), [])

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
  const splitterCleanupRef = useRef<(() => void) | null>(null)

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

  // Clean up any pending undo timers and splitter drag listeners on unmount (Minor #8).
  useEffect(() => {
    return () => {
      splitterCleanupRef.current?.()
      splitterCleanupRef.current = null
      const active = pendingUndoRef.current
      if (active) {
        active.settled = true
        window.clearTimeout(active.timerId)
        window.clearInterval(active.tickId)
        pendingUndoRef.current = null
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
    () => (mail.data ?? []).filter((m) => !m.current.trashed && !hiddenMailIds.has(m.id)),
    [mail.data, hiddenMailIds],
  )
  const byTabAndLabel = useMemo(
    () => all.filter((m) => {
      if (tabOfMailRecord(m) !== activeTab) return false
      if (activeLabel) {
        const needle = activeLabel.toLowerCase()
        const matchesLabel = labelsOfMailRecord(m).some((l) => l.toLowerCase() === needle)
          || tagsOf(m).some((t) => t.toLowerCase() === needle)
        if (!matchesLabel) return false
      }
      return true
    }),
    [all, activeTab, activeLabel],
  )
  const shown = useMemo(
    () => (view === null ? byTabAndLabel : byTabAndLabel.filter((m) => tagsOf(m).includes(view))),
    [byTabAndLabel, view],
  )
  const current = shown.find((m) => m.id === selected) ?? null

  // Critical #3: Load owner-decrypted subject/body via GET /api/v1/patient/:id/view when a PHI mail is expanded.
  useEffect(() => {
    if (!expandedId) return
    const expandedMail = shown.find((m) => m.id === expandedId)
    if (!expandedMail || !isMailPatientClassified(expandedMail, patientOverrides)) return
    if (ownerDecryptedViews[expandedId]) return
    if (typeof fetch !== 'function') return

    let alive = true
    void fetch(`/api/v1/patient/${encodeURIComponent(expandedId)}/view`, {
      method: 'GET',
      credentials: 'same-origin',
    })
      .then(async (res) => {
        if (!res.ok) return
        const data = (await res.json()) as { ownerVisible?: { subject?: string; body?: string } }
        if (alive && data.ownerVisible) {
          setOwnerDecryptedViews((prev) => ({
            ...prev,
            [expandedId]: {
              subject: data.ownerVisible?.subject ?? text(expandedMail.current.fields.title),
              body: data.ownerVisible?.body ?? expandedMail.current.body,
            },
          }))
        }
      })
      .catch(() => { /* stand-in/offline fallback */ })
    return () => { alive = false }
  }, [expandedId, ownerDecryptedViews, patientOverrides, shown])

  const settleAndCommit = useCallback((entry: PendingUndo) => {
    if (entry.settled) return
    entry.settled = true
    window.clearTimeout(entry.timerId)
    window.clearInterval(entry.tickId)
    if (pendingUndoRef.current?.id === entry.id) {
      pendingUndoRef.current = null
    }
    setPendingUndo((prev) => (prev && prev.id === entry.id ? null : prev))
    void entry.commit().catch(() => {
      setHiddenMailIds((prev) => {
        const next = new Set(prev)
        for (const id of entry.mailIds) next.delete(id)
        return next
      })
    })
  }, [])

  const scheduleUndoableAction = useCallback((
    mailIds: string[],
    label: string,
    commit: () => Promise<void>,
  ) => {
    // Synchronously finalize any previous pending undo before starting a new one (Major #6).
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
      if (entry.settled) return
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

  const handleIgnoreAndBin = useCallback((target: RecordView) => {
    const title = text(target.current.fields.title) || '(no subject)'
    const key = `gb4-ignore-bin-${target.id}-${target.current.content_hash.slice(0, 12)}`
    scheduleUndoableAction(
      [target.id],
      `Ignored & moved "${title}" to Bin (30d · zero body retained)`,
      async () => {
        const created = await api.createActionProposal(
          'mail.trash',
          { mail_id: target.id },
          'Ignore & Bin (V2-18/V2-36): zero body/digest/PDF retained; content-free tombstone only.',
          target.id,
          key,
        )
        await api.approveAction(created.id, created.action_hash, `${key}-approve`)
        mail.reload()
      },
    )
  }, [api, mail, scheduleUndoableAction])

  const handleQuickArchive = useCallback((target: RecordView) => {
    const title = text(target.current.fields.title) || '(no subject)'
    const key = `gb4-archive-${target.id}-${target.current.content_hash.slice(0, 12)}`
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
        await api.approveAction(created.id, created.action_hash, `${key}-approve`)
        mail.reload()
      },
    )
  }, [api, mail, scheduleUndoableAction])

  const handleCommitPipeline = useCallback(async (
    target: RecordView,
    draft: ProposalDraftState,
    opts?: { advanceNext?: boolean },
  ) => {
    setFailedStep(null)
    const baseKey = `gb4-commit-${target.id}-${target.current.content_hash.slice(0, 12)}`

    // Step 2: Saved non-quarantined attachments -> approval-gated pdf.file proposals (never sending PDF password)
    if (draft.retention !== 'ignore') {
      const attachments = extractAttachments(target)
      for (const att of attachments) {
        if (att.quarantined) continue
        if (draft.attachmentActions[att.id] !== 'save') continue
        const fileKey = `${baseKey}-pdf-${att.sha256.slice(0, 12)}`
        const renamed = draft.attachmentRenames[att.id]?.trim() || null
        try {
          const created = await api.createActionProposal(
            'pdf.file',
            {
              mail_id: target.id,
              attachment_name: att.name,
              attachment_hash: att.sha256,
              folder: draft.filingFolder,
              naming: 'iso_date_content',
              file_name: renamed,
              password_protected: Boolean(att.passwordProtected),
              target: draft.filingTarget,
              workspace: draft.workspaces[0] || 'Personal',
            },
            `File attachment ${att.name} to ${draft.filingFolder}`,
            target.id,
            fileKey,
          )
          await api.approveAction(created.id, created.action_hash, `${fileKey}-approve`)
        } catch (err) {
          setFailedStep({
            stepKey: `pdf-${att.id}`,
            label: `File ${att.name}`,
            error: err instanceof Error ? err.message : 'Failed to file attachment',
            idempotencyKey: fileKey,
          })
          return
        }
      }
    }

    // Step 3A: NamBox Workspace tags (if changed)
    const existingTags = tagsOf(target)
    const tagsChanged = draft.retention !== 'ignore'
      && (draft.workspaces.length !== existingTags.length
        || draft.workspaces.some((w) => !existingTags.includes(w)))

    if (tagsChanged) {
      const tagKey = `${baseKey}-tags`
      try {
        await api.tagMail(target.id, target.current.id, target.current.content_hash, draft.workspaces, tagKey)
      } catch (err) {
        setFailedStep({
          stepKey: 'tags',
          label: 'Update Workspaces',
          error: err instanceof Error ? err.message : 'Failed to update workspaces',
          idempotencyKey: tagKey,
        })
        return
      }
    }

    // Step 3B: Gmail labels (added labels -> approval-gated mail.label_add)
    if (draft.retention !== 'ignore' && draft.gmailLabels.length > 0) {
      const existingGmailLabels = labelsOfMailRecord(target)
      for (const lbl of draft.gmailLabels) {
        if (existingGmailLabels.includes(lbl)) continue
        const lblKey = `${baseKey}-label-${lbl.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        try {
          const created = await api.createActionProposal(
            'mail.label_add',
            { mail_id: target.id, label: lbl },
            `Add Gmail label "${lbl}"`,
            target.id,
            lblKey,
          )
          await api.approveAction(created.id, created.action_hash, `${lblKey}-approve`)
        } catch (err) {
          setFailedStep({
            stepKey: `label-${lbl}`,
            label: `Gmail label ${lbl}`,
            error: err instanceof Error ? err.message : 'Failed to add Gmail label',
            idempotencyKey: lblKey,
          })
          return
        }
      }
    }

    // Step 4 / Internal Remark: persist non-empty owner remark onto canonical record body when changed
    if (draft.retention !== 'ignore' && draft.internalRemark.trim()) {
      const remarkKey = `${baseKey}-remark`
      const updatedBody = target.current.body
        ? `${target.current.body}\n\n[Remark] ${draft.internalRemark.trim()}`
        : `[Remark] ${draft.internalRemark.trim()}`
      try {
        await api.editRecord(
          target.id,
          target.current.id,
          target.current.content_hash,
          { body: { op: 'replace', text: updatedBody } },
          remarkKey,
        )
      } catch {
        // Non-blocking if version moved after tagMail; next reload reconciles
      }
    }

    // Optional learned rule
    if (draft.learnRule && text(target.current.fields.sender)) {
      const ruleKey = `${baseKey}-rule`
      const senderAddr = text(target.current.fields.sender)
      const actionMap: Record<ProposalDraftState['disposition'], 'keep' | 'archive' | 'trash'> = {
        keep: 'keep',
        archive: 'archive',
        bin: 'trash',
        spam: 'trash',
      }
      try {
        await api.createRule(
          {
            name: `Learned: ${senderAddr}`,
            when: { sender: senderAddr },
            then: { add_tags: draft.workspaces, action: actionMap[draft.disposition] },
          },
          ruleKey,
        )
      } catch {
        // Non-blocking if a duplicate rule already exists
      }
    }

    // Step 5A: Gmail disposition (undoable for 5s when archiving/binning/spam)
    const title = text(target.current.fields.title) || '(no subject)'
    if (draft.disposition === 'bin') {
      handleIgnoreAndBin(target)
    } else if (draft.disposition === 'archive') {
      handleQuickArchive(target)
    } else if (draft.disposition === 'spam') {
      const spamKey = `${baseKey}-spam`
      scheduleUndoableAction([target.id], `Marked "${title}" as Spam`, async () => {
        const created = await api.createActionProposal(
          'mail.trash',
          { mail_id: target.id },
          'Owner disposition: Spam.',
          target.id,
          spamKey,
        )
        await api.approveAction(created.id, created.action_hash, `${spamKey}-approve`)
        mail.reload()
      })
    }

    if (opts?.advanceNext) {
      const idx = shown.findIndex((m) => m.id === target.id)
      const next = shown[idx + 1] ?? shown[idx - 1] ?? null
      setSelected(next?.id ?? null)
      setExpandedId(next?.id ?? null)
    }
  }, [api, handleIgnoreAndBin, handleQuickArchive, mail, scheduleUndoableAction, shown])

  const handleDeleteForever = useCallback(async (target: RecordView) => {
    const key = `gb4-del-forever-${target.id}-${target.current.content_hash.slice(0, 12)}`
    const created = await api.createActionProposal(
      'mail.delete_forever',
      { mail_id: target.id },
      'Owner explicit single-item Delete forever confirmation (V2-36).',
      target.id,
      key,
    )
    await api.approveAction(created.id, created.action_hash, `${key}-approve`)
    setHiddenMailIds((prev) => new Set(prev).add(target.id))
    mail.reload()
  }, [api, mail])

  const handleApplySimilar = useCallback(async (refs: SimilarMailRef[], draft: ProposalDraftState) => {
    const ids = refs.map((r) => r.id).sort()
    if (ids.length === 0) return
    const hashSig = [...refs].sort((a, b) => a.id.localeCompare(b.id)).map((r) => r.contentHash.slice(0, 6)).join('-')
    const key = `gb4-similar-${ids.length}-${hashSig}`
    scheduleUndoableAction(
      ids,
      `Applied to ${ids.length} similar mail(s) in same workspace`,
      async () => {
        if (draft.disposition === 'bin') {
          const created = await api.createActionProposal(
            'mail.trash_batch',
            { mail_ids: ids },
            `Apply to ${ids.length} similar (single-workspace exact-hash batch).`,
            null,
            key,
          )
          await api.approveAction(created.id, created.action_hash, `${key}-approve`)
        }
        mail.reload()
      },
    )
  }, [api, mail, scheduleUndoableAction])

  const handleBatchArchive = useCallback(() => {
    const selectedMails = shown.filter((m) => checkedIds.has(m.id))
    if (selectedMails.length === 0) return
    const ids = selectedMails.map((m) => m.id).sort()
    scheduleUndoableAction(ids, `Archived ${ids.length} selected mail(s)`, async () => {
      for (const m of selectedMails) {
        const key = `gb4-batch-arch-${m.id}-${m.current.content_hash.slice(0, 12)}`
        const created = await api.createActionProposal('mail.archive', { mail_id: m.id }, 'Batch archive.', m.id, key)
        await api.approveAction(created.id, created.action_hash, `${key}-approve`)
      }
      mail.reload()
    })
  }, [api, checkedIds, mail, scheduleUndoableAction, shown])

  const handleBatchBin = useCallback(() => {
    const selectedMails = shown.filter((m) => checkedIds.has(m.id))
    if (selectedMails.length === 0) return
    const ids = selectedMails.map((m) => m.id).sort()
    const key = deterministicBatchKey('gb4-batch-bin', selectedMails)
    scheduleUndoableAction(ids, `Moved ${ids.length} selected mail(s) to Bin (30d)`, async () => {
      const created = await api.createActionProposal(
        'mail.trash_batch',
        { mail_ids: ids },
        'Batch move to Bin (30d safety net).',
        null,
        key,
      )
      await api.approveAction(created.id, created.action_hash, `${key}-approve`)
      mail.reload()
    })
  }, [api, checkedIds, mail, scheduleUndoableAction, shown])

  // Critical #3 + Re-review Critical #1: Persist Patient / Classified toggle to POST /api/v1/patient/:recordId/toggle.
  // Fails closed on any non-2xx or network error on real server APIs (and on 503/rejected fetch in all modes),
  // surfacing setSyncError without setting patientOverrides so UI never claims encryption when Postgres stays plaintext.
  const executePatientToggle = useCallback(async (
    target: RecordView,
    nextState: boolean,
    confirmDeclassify = false,
  ) => {
    const isStandIn = api instanceof StandInApi
    const idempotencyKey = `gb4-patient-${nextState ? 'on' : 'off'}-${target.id}-${target.current.content_hash.slice(0, 12)}`
    setSyncError(null)
    try {
      if (typeof fetch !== 'function') {
        if (isStandIn) {
          setPatientOverrides((prev) => ({ ...prev, [target.id]: nextState }))
          return
        }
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
      if (res.ok) {
        const data = (await res.json()) as {
          view?: { ownerVisible?: { subject?: string; body?: string } }
        }
        setPatientOverrides((prev) => ({ ...prev, [target.id]: nextState }))
        if (nextState && data.view?.ownerVisible) {
          setOwnerDecryptedViews((prev) => ({
            ...prev,
            [target.id]: {
              subject: data.view?.ownerVisible?.subject ?? text(target.current.fields.title),
              body: data.view?.ownerVisible?.body ?? target.current.body,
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
  }, [api, mail])

  const handleTogglePatient = useCallback((target: RecordView, nextState: boolean) => {
    if (!nextState) {
      setDeclassifyTarget(target)
      return
    }
    void executePatientToggle(target, true, false)
  }, [executePatientToggle])

  // Keyboard triage (V2-08): J / K / Enter / E / # / ! / Cmd+Enter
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
      } else if (e.key === '!' && current && !readOnlyTab) {
        e.preventDefault()
        const key = `gb4-kbd-spam-${current.id}-${current.current.content_hash.slice(0, 12)}`
        scheduleUndoableAction([current.id], `Marked "${text(current.current.fields.title) || '(no subject)'}" as Spam`, async () => {
          const created = await api.createActionProposal('mail.trash', { mail_id: current.id }, 'Keyboard spam (!).', current.id, key)
          await api.approveAction(created.id, created.action_hash, `${key}-approve`)
          mail.reload()
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [api, current, handleIgnoreAndBin, handleQuickArchive, mail, readOnlyTab, scheduleUndoableAction, selected, shown])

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

  const similarForCurrent: SimilarMailRef[] = useMemo(() => {
    if (!current) return []
    const currentSender = text(current.current.fields.sender).toLowerCase()
    const currentWs = tagsOf(current)[0] ?? ''
    if (!currentSender) return []
    return shown
      .filter((m) => m.id !== current.id
        && text(m.current.fields.sender).toLowerCase() === currentSender
        && (!currentWs || tagsOf(m).includes(currentWs)))
      .map((m) => ({
        id: m.id,
        versionId: m.current.id,
        contentHash: m.current.content_hash,
        workspace: tagsOf(m)[0] ?? currentWs,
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

      {/* Batch bar: Archive & Bin (30d) only — ZERO batched Delete forever */}
      {checkedIds.size > 0 && !readOnlyTab ? (
        <div className={css.batchBar} data-testid="inbox-batch-bar">
          <span><strong>{checkedIds.size}</strong> selected</span>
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
                        {text(m.current.fields.sender)}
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
                                {att.quarantined ? '🔒 ' : att.mime.includes('pdf') ? '📄 ' : '📎 '}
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

        {/* Sticky drag-resizable collapsible right panel (V2-02) */}
        {current ? (
          panelCollapsed ? (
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
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize panel"
                data-testid="inbox-splitter"
                className={css.splitter}
                onMouseDown={startSplitterDrag}
              />
              <div className={css.panelCol} style={{ width: `${panelWidth}px` }} data-testid="inbox-right-panel">
                <MailPanel
                  mail={current}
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
                  onRetryFailedStep={() => setCommitTrigger((n) => n + 1)}
                  commitTrigger={commitTrigger}
                  suggestions={(proposals.data ?? []).filter((p) => p.items.some((i) => i.record_id === current.id))}
                />
              </div>
            </>
          )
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
              <strong>{text(declassifyTarget.current.fields.title) || '(no subject)'}</strong> will return to normal sensitivity.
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

  return (
    <section className={css.panel} aria-label="Selected mail">
      <div className={css.panelHeader}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>{text(mail.current.fields.title) || '(no subject)'}</h2>
          <div className={css.meta}>{text(mail.current.fields.sender)}</div>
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
