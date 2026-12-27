// GB4 (V2-36): Full 1→5 Dashed Proposal Command Center pipeline.
// Strictly zero AI calls in the approval/commit path.
// Zero Gmail "delete attachment" actions (per-attachment "Don't save" pill only).
// Single-item explicit confirmation modal for "Delete forever…"; never batched or default.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FacetOption, RecordView } from '../../api/contract'
import { labelsOfMailRecord } from '../../api/mailV2'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import { FilingPicker, type FilingProposalDraft } from '../FilingPicker'
import {
  buildHazelRulePreview,
  deriveIndiaFy,
  extractAttachments,
  extractDocumentDateIso,
  formatBytes,
  type AttachmentAction,
  type EngineProposalOption,
  type FollowUpAction,
  type GmailDisposition,
  type PartialFailureStep,
  type PriorityLevel,
  type ProposalDraftState,
  type ProposalEngineKey,
  type RetentionMode,
  type SimilarMailRef,
  type TriageStage,
} from './types'
import css from './ProposalCommandCenter.module.css'

export interface ProposalCommandCenterProps {
  mail: RecordView
  tagOptions: FacetOption[]
  gmailLabelsAvailable?: string[]
  similarMails?: SimilarMailRef[]
  engineProposals?: readonly EngineProposalOption[]
  isPatientClassified?: boolean
  /** True when the record is held or un-decrypted PHI — masks metadata and suppresses attachments/FilingPicker. */
  masked?: boolean
  trustedSender?: boolean
  onTogglePatient?: (classified: boolean) => void | Promise<void>
  onIgnoreAndBin: (mail: RecordView) => void | Promise<void>
  onCommit: (mail: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) => void | Promise<void>
  onApplySimilar?: (refs: SimilarMailRef[], draft: ProposalDraftState) => void | Promise<void>
  onSaveDraft?: (mail: RecordView, draft: ProposalDraftState) => void | Promise<void>
  onDeleteForever: (mail: RecordView) => void | Promise<void>
  /** Optional AI Instruction handler — strictly returns a revised draft only, never executes. */
  onReviseDraftWithAi?: (mail: RecordView, draft: ProposalDraftState, instruction: string) => Promise<Partial<ProposalDraftState>>
  failedStep?: PartialFailureStep | null
  onRetryFailedStep?: (step: PartialFailureStep) => void | Promise<void>
  /** Incrementing counter to trigger Do it! via Cmd+Enter from Inbox keyboard handler. */
  commitTrigger?: number
}

const RETENTION_OPTIONS: Array<{ key: RetentionMode; label: string }> = [
  { key: 'ignore', label: 'Ignore' },
  { key: 'one_liner', label: 'One-liner' },
  { key: 'summary_points', label: 'Summary + Key points' },
  { key: 'full_mail', label: 'Full mail' },
]

const ATTACHMENT_ACTIONS: Array<{ key: AttachmentAction; label: string; comingSoon?: boolean }> = [
  { key: 'save', label: 'Save' },
  { key: 'digest', label: 'Digest', comingSoon: true },
  { key: 'dont_save', label: "Don't save" },
  { key: 'rename', label: 'Rename' },
]

const DEFAULT_ENGINE_SLOTS: ReadonlyArray<{ engine: ProposalEngineKey; label: string }> = [
  { engine: 'ai', label: 'Generative AI' },
  { engine: 'ml', label: 'Decision Model / Local ML' },
  { engine: 'rules', label: 'Plain Code / Rules' },
]

function resolveEngineProposals(
  provided: readonly EngineProposalOption[] | undefined,
): EngineProposalOption[] {
  const byKey = new Map<ProposalEngineKey, EngineProposalOption>()
  for (const item of provided ?? []) {
    byKey.set(item.engine, item)
  }
  return DEFAULT_ENGINE_SLOTS.map((slot) => {
    const existing = byKey.get(slot.engine)
    if (existing) return existing
    return {
      engine: slot.engine,
      label: slot.label,
      status: 'not_run',
      workspaces: [],
      tags: [],
      disposition: null,
    }
  })
}

function summarizeEngineOption(opt: EngineProposalOption): string {
  if (opt.status !== 'ready') return 'Not run yet'
  const parts: string[] = []
  if (opt.workspaces.length > 0) parts.push(opt.workspaces.join(', '))
  if (opt.tags.length > 0) parts.push(opt.tags.map((t) => `#${t}`).join(' '))
  if (opt.disposition) {
    const dispText: Record<GmailDisposition, string> = {
      keep: 'Keep in Inbox',
      archive: 'Archive',
      bin: 'Bin',
      spam: 'Spam',
    }
    parts.push(dispText[opt.disposition])
  }
  return parts.length > 0 ? parts.join(' · ') : (opt.rationale || 'Suggestion ready')
}

function deriveFilingEntity(mail: RecordView): string {
  const sender = typeof mail.current.fields.sender === 'string' ? mail.current.fields.sender.trim() : ''
  if (sender) {
    const beforeAngle = sender.split('<')[0]?.trim().replace(/^["']|["']$/g, '')
    if (beforeAngle && !beforeAngle.includes('@')) return beforeAngle.slice(0, 40)
    const domain = sender.match(/@([^.>\s]+)/)?.[1]
    if (domain) return `${domain.charAt(0).toUpperCase()}${domain.slice(1)}`
  }
  const title = typeof mail.current.fields.title === 'string' ? mail.current.fields.title.trim() : ''
  return title.split(/\s+/).slice(0, 2).join(' ').slice(0, 40) || 'Document'
}

const PRIORITIES: Array<{ key: PriorityLevel; label: string }> = [
  { key: 'low', label: 'Low' },
  { key: 'normal', label: 'Normal' },
  { key: 'high', label: 'High' },
  { key: 'urgent', label: 'Urgent' },
]

const DISPOSITIONS: Array<{ key: GmailDisposition; label: string; comingSoon?: boolean }> = [
  { key: 'keep', label: 'Keep' },
  { key: 'archive', label: 'Archive' },
  { key: 'bin', label: 'Bin' },
  { key: 'spam', label: 'Spam', comingSoon: true },
]

const FOLLOW_UPS: Array<{ key: FollowUpAction; label: string; danger?: boolean; comingSoon?: boolean }> = [
  { key: 'reply_all', label: 'Reply/All' },
  { key: 'forward', label: 'Forward', comingSoon: true },
  { key: 'draft', label: 'Draft' },
  { key: 'task', label: 'Task', comingSoon: true },
  { key: 'event', label: 'Event', comingSoon: true },
  { key: 'open_link', label: 'Open Link', comingSoon: true },
  { key: 'zoho_ledger', label: 'Zoho/Ledger', comingSoon: true },
  { key: 'snooze', label: 'Snooze', comingSoon: true },
  { key: 'download', label: 'Download', comingSoon: true },
  { key: 'patient_classified', label: 'Patient / Classified', danger: true },
  { key: 'pin', label: 'Pin', comingSoon: true },
  { key: 'mark_duplicate', label: 'Mark Duplicate', comingSoon: true },
]

const DEFAULT_DEPARTMENTS = ['General', 'Finance & Tax', 'Clinic Care', 'Operations', 'Family']
const DEFAULT_TAG_SUGGESTIONS = ['Invoices', 'Follow-Up', 'Receipts', 'Waiting']

function initialDraftFor(mail: RecordView, isPatientClassified: boolean): ProposalDraftState {
  const attachments = extractAttachments(mail)
  const attachmentActions: Record<string, AttachmentAction> = {}
  for (const att of attachments) {
    attachmentActions[att.id] = att.quarantined || att.autoSkippedSignature || !att.isPdf ? 'dont_save' : 'save'
  }
  const existingWorkspaces = Array.isArray(mail.current.fields.workspace_tags)
    ? (mail.current.fields.workspace_tags as string[])
    : []
  // CR #35: Use labelsOfMailRecord so Gmail system labels (\Important, \Inbox) are not treated as user labels.
  const existingLabels = labelsOfMailRecord(mail)
  const fy = deriveIndiaFy(mail)

  return {
    retention: 'summary_points',
    attachmentActions,
    attachmentRenames: {},
    filingTarget: 'both',
    filingFolder: `${existingWorkspaces[0] || 'Personal'}/${fy}/Invoices & Receipts`,
    workspaces: existingWorkspaces,
    department: typeof mail.current.fields.department === 'string' ? mail.current.fields.department : 'General',
    gmailLabels: existingLabels,
    removeInbox: false,
    priority: 'normal',
    stage: 'inbox',
    waitingOn: '',
    tags: [],
    disposition: 'archive',
    followUps: isPatientClassified ? ['patient_classified'] : [],
    replyText: '',
    forwardTo: '',
    taskTitle: '',
    snoozeUntil: '',
    internalRemark: '',
    aiInstruction: '',
    learnRule: true,
  }
}

/** Local deterministic instruction parser: whole commands only, rejects negations (CR #24). */
function parseLocalDraftInstruction(instruction: string): Partial<ProposalDraftState> {
  const patch: Partial<ProposalDraftState> = {}
  const negatedUrgent = /\b(?:not|never|don't|do\s+not)\s+(?:(?:mark|set)\s+)?urgent\b/i.test(instruction)
  if (!negatedUrgent && /\b(?:(?:mark|set)\s+)?urgent\b/i.test(instruction)) {
    patch.priority = 'urgent'
  }
  const negatedKeep = /\b(?:not|never|don't|do\s+not)\s+keep(?:\s+in\s+inbox)?\b/i.test(instruction)
  const negatedBin = /\b(?:not|never|don't|do\s+not)\s+(?:move\s+to\s+bin|bin(?:\s+(?:this|it|mail))?)\b/i.test(instruction)
  const negatedArchive = /\b(?:not|never|don't|do\s+not)\s+archive(?:\s+(?:this|it|mail))?\b/i.test(instruction)

  if (!negatedKeep && /\bkeep(?:\s+in\s+inbox)?\b/i.test(instruction)) {
    patch.disposition = 'keep'
  } else if (!negatedBin && /\b(?:move\s+to\s+bin|bin\s+(?:this|it|mail))\b/i.test(instruction)) {
    patch.disposition = 'bin'
  } else if (!negatedArchive && /\barchive(?:\s+(?:this|it|mail))?\b/i.test(instruction)) {
    patch.disposition = 'archive'
  }
  return patch
}

export function ProposalCommandCenter({
  mail,
  tagOptions,
  gmailLabelsAvailable = ['Invoices', 'Receipts', 'Clinic', 'Follow-Up'],
  similarMails = [],
  engineProposals,
  isPatientClassified = false,
  masked = false,
  trustedSender = false,
  onTogglePatient,
  onIgnoreAndBin,
  onCommit,
  onApplySimilar,
  onSaveDraft,
  onDeleteForever,
  onReviseDraftWithAi,
  failedStep = null,
  onRetryFailedStep,
  commitTrigger = 0,
}: ProposalCommandCenterProps) {
  const attachments = useMemo(() => (masked ? [] : extractAttachments(mail)), [mail, masked])
  const resolvedEngines = useMemo(() => resolveEngineProposals(engineProposals), [engineProposals])
  const [draft, setDraft] = useState<ProposalDraftState>(() => initialDraftFor(mail, isPatientClassified))
  const [selectedEngine, setSelectedEngine] = useState<ProposalEngineKey | null>(null)
  const [engineNotice, setEngineNotice] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [newGmailLabel, setNewGmailLabel] = useState('')
  const [newTag, setNewTag] = useState('')
  const [aiDraftStatus, setAiDraftStatus] = useState<string | null>(null)
  const [revisingAi, setRevisingAi] = useState(false)

  // CR #26: remember pre-Ignore disposition so leaving Ignore restores it cleanly.
  const preIgnoreDispositionRef = useRef<GmailDisposition>('archive')
  // Major #5: track engine-applied tags so switching engines replaces cleanly without accumulating stale tags.
  const lastEngineTagsRef = useRef<string[]>([])
  // Critical #4: track last handled trigger so remounting with commitTrigger > 0 never auto-approves.
  const lastHandledTrigger = useRef(commitTrigger)
  // Major #7: track active mail ID so stale async AI revisions never overwrite another mail's draft.
  const activeMailIdRef = useRef(mail.id)
  activeMailIdRef.current = mail.id

  useEffect(() => {
    const nextDraft = initialDraftFor(mail, isPatientClassified)
    setDraft(nextDraft)
    preIgnoreDispositionRef.current = nextDraft.disposition
    lastEngineTagsRef.current = []
    setSelectedEngine(null)
    setEngineNotice(null)
    setMenuOpen(false)
    setDeleteModalOpen(false)
    setAiDraftStatus(null)
    setRevisingAi(false)
  }, [mail.id])

  function applyEngineProposal(opt: EngineProposalOption) {
    if (opt.status !== 'ready') return
    setSelectedEngine(opt.engine)
    setDraft((prev) => {
      const prevEngineTags = lastEngineTagsRef.current
      const manualTags = prev.tags.filter((t) => !prevEngineTags.includes(t))
      // CodeRabbit Minor #5: Track only tags actually added by this engine so switching engines never strips manual tags.
      const addedByEngine = opt.tags.filter((t) => !manualTags.includes(t))
      lastEngineTagsRef.current = addedByEngine
      const nextTags = Array.from(new Set([...manualTags, ...addedByEngine]))
      if (opt.disposition && prev.retention === 'ignore') {
        // CWE-212: Preserve Ignore mode's Bin lock; store engine disposition for when leaving Ignore.
        preIgnoreDispositionRef.current = opt.disposition
      }
      const nextDisposition = prev.retention === 'ignore'
        ? 'bin'
        : (opt.disposition ?? prev.disposition)
      return {
        ...prev,
        workspaces: opt.workspaces.length > 0 ? [...opt.workspaces] : prev.workspaces,
        tags: nextTags,
        disposition: nextDisposition,
      }
    })
    setEngineNotice(`Loaded ${opt.label} proposal into draft — review and click Do it! to approve.`)
  }

  const handleFilingPickerChange = useCallback((filingDraft: FilingProposalDraft & { valid?: boolean; error?: string | null }) => {
    const valid = filingDraft.valid ?? true
    const error = filingDraft.error ?? null
    setDraft((prev) => {
      if (
        prev.filingTarget === filingDraft.target
        && prev.filingFolder === filingDraft.folder
        && prev.filingFileName === filingDraft.file_name
        && prev.filingPasswordProtected === filingDraft.password_protected
        && prev.filingFyFolder === filingDraft.fy_folder
        && prev.filingCategory === filingDraft.category
        && prev.filingPermanent === filingDraft.permanent
        && prev.filingWorkspace === filingDraft.workspace
        && prev.filingValid === valid
        && prev.filingError === error
      ) {
        return prev
      }
      return {
        ...prev,
        filingTarget: filingDraft.target,
        filingFolder: filingDraft.folder,
        filingFileName: filingDraft.file_name,
        filingPasswordProtected: filingDraft.password_protected,
        filingFyFolder: filingDraft.fy_folder,
        filingCategory: filingDraft.category,
        filingPermanent: filingDraft.permanent,
        filingWorkspace: filingDraft.workspace,
        filingValid: valid,
        filingError: error,
      }
    })
  }, [])

  useEffect(() => {
    setDraft((prev) => {
      const has = prev.followUps.includes('patient_classified')
      if (isPatientClassified) {
        const cleaned = prev.followUps.filter((f) => f !== 'reply_all' && f !== 'draft')
        const nextFollowUps = has ? cleaned : [...cleaned, 'patient_classified' as FollowUpAction]
        if (nextFollowUps.length === prev.followUps.length && has) return prev
        return { ...prev, followUps: nextFollowUps, replyText: '' }
      }
      if (!isPatientClassified && has) {
        return { ...prev, followUps: prev.followUps.filter((f) => f !== 'patient_classified') }
      }
      return prev
    })
  }, [isPatientClassified])

  const sender = masked ? '' : (typeof mail.current.fields.sender === 'string' ? mail.current.fields.sender : '')
  const title = masked
    ? (isPatientClassified ? 'Patient / Classified (encrypted)' : 'Held: possible patient mail')
    : (typeof mail.current.fields.title === 'string' ? mail.current.fields.title : '(no subject)')
  const hasQuarantined = attachments.some((a) => a.quarantined)
  // CR #33 + Qodo #2: show filing target box whenever Save or Rename is active on a non-quarantined PDF attachment.
  const hasSavedAttachment = !masked && attachments.some(
    (a) => !a.quarantined && a.isPdf && (draft.attachmentActions[a.id] === 'save' || draft.attachmentActions[a.id] === 'rename'),
  )
  const filingInvalid = draft.retention !== 'ignore' && hasSavedAttachment && draft.filingValid === false

  useEffect(() => {
    if (commitTrigger > lastHandledTrigger.current) {
      lastHandledTrigger.current = commitTrigger
      if (!filingInvalid) {
        void onCommit(mail, draft)
      }
    }
  }, [commitTrigger, filingInvalid])
  const hasPasswordPdf = !masked && attachments.some((a) => a.passwordProtected)
  const isIgnoreMode = draft.retention === 'ignore'
  const showTrustedWarning = trustedSender && (draft.disposition === 'bin' || draft.disposition === 'spam')
  const hazelPreview = buildHazelRulePreview(sender, draft)

  // Qodo #20 + CR #40: strict single-workspace constraint for "Apply to N similar" (V2-36 / Decision 226).
  // Never spans multiple workspaces; if 0 workspaces selected, matches only mails that also have 0 workspaces.
  const singleWorkspaceAllowed = draft.workspaces.length <= 1
  const activePrimaryWorkspace = draft.workspaces[0] ?? ''
  const eligibleSimilar = singleWorkspaceAllowed
    ? similarMails.filter((s) => s.id !== mail.id && s.workspace === activePrimaryWorkspace)
    : []

  const visibleFailedStep = failedStep && failedStep.mailId === mail.id ? failedStep : null

  function handleSelectRetention(nextRetention: RetentionMode) {
    setDraft((prev) => {
      if (nextRetention === 'ignore' && prev.retention !== 'ignore') {
        preIgnoreDispositionRef.current = prev.disposition
        return { ...prev, retention: 'ignore', disposition: 'bin' }
      }
      if (nextRetention !== 'ignore' && prev.retention === 'ignore') {
        return { ...prev, retention: nextRetention, disposition: preIgnoreDispositionRef.current }
      }
      return { ...prev, retention: nextRetention }
    })
  }

  function toggleWorkspace(key: string) {
    setDraft((prev) => ({
      ...prev,
      workspaces: prev.workspaces.includes(key)
        ? prev.workspaces.filter((w) => w !== key)
        : [...prev.workspaces, key],
    }))
  }

  function toggleGmailLabel(label: string) {
    setDraft((prev) => ({
      ...prev,
      gmailLabels: prev.gmailLabels.includes(label)
        ? prev.gmailLabels.filter((l) => l !== label)
        : [...prev.gmailLabels, label],
    }))
  }

  function addCustomGmailLabel() {
    const trimmed = newGmailLabel.trim()
    if (!trimmed) return
    if (!draft.gmailLabels.includes(trimmed)) {
      setDraft((prev) => ({ ...prev, gmailLabels: [...prev.gmailLabels, trimmed] }))
    }
    setNewGmailLabel('')
  }

  function toggleTag(tag: string) {
    setDraft((prev) => ({
      ...prev,
      tags: prev.tags.includes(tag) ? prev.tags.filter((t) => t !== tag) : [...prev.tags, tag],
    }))
  }

  function addCustomTag() {
    const trimmed = newTag.trim()
    if (!trimmed) return
    if (!draft.tags.includes(trimmed)) {
      setDraft((prev) => ({ ...prev, tags: [...prev.tags, trimmed] }))
    }
    setNewTag('')
  }

  function toggleFollowUp(action: FollowUpAction) {
    if (action === 'patient_classified' && onTogglePatient) {
      void onTogglePatient(!isPatientClassified)
      return
    }
    setDraft((prev) => ({
      ...prev,
      followUps: prev.followUps.includes(action)
        ? prev.followUps.filter((f) => f !== action)
        : [...prev.followUps, action],
    }))
  }

  async function handleAiInstruction() {
    const instruction = draft.aiInstruction.trim()
    if (!instruction || revisingAi) return
    const targetMailId = mail.id
    setRevisingAi(true)
    setAiDraftStatus(null)
    try {
      let patch: Partial<ProposalDraftState>
      if (onReviseDraftWithAi) {
        patch = await onReviseDraftWithAi(mail, draft, instruction)
        if (activeMailIdRef.current !== targetMailId) return
      } else {
        patch = parseLocalDraftInstruction(instruction)
        if (activeMailIdRef.current !== targetMailId) return
      }
      if (Object.keys(patch).length === 0) {
        setAiDraftStatus('No draft changes matched that instruction (nothing executed).')
        return
      }
      setDraft((prev) => ({ ...prev, ...patch }))
      setAiDraftStatus('Draft updated — review and click Do it! to approve (nothing executed).')
    } finally {
      if (activeMailIdRef.current === targetMailId) {
        setRevisingAi(false)
      }
    }
  }

  const allGmailLabels = Array.from(new Set([...gmailLabelsAvailable, ...draft.gmailLabels]))
  const allTagChips = Array.from(new Set([...DEFAULT_TAG_SUGGESTIONS, ...draft.tags]))

  return (
    <section className={css.center} aria-label="Proposal Command Center" data-testid="proposal-command-center">
      {/* Header: 1-line strip + content badges + 1-click Ignore & Bin */}
      <div className={css.header}>
        <div className={css.headerLeft}>
          <span className={css.eyebrow}>Proposal Pipeline</span>
          <div className={css.badgeStrip} aria-label="Content badges">
            {attachments.filter((a) => !a.quarantined).length > 0 ? (
              <button type="button" className={css.contentBadge} title="Attachments" aria-label="Attachments badge">
                <Icon name="paperclip" size={12} /> {attachments.filter((a) => !a.quarantined).length}
              </button>
            ) : null}
            {hasQuarantined ? (
              <span className={css.quarantineBadge} data-testid="pipeline-quarantine-badge">
                <Icon name="lock" size={12} /> Quarantined file blocked
              </span>
            ) : null}
            {isPatientClassified ? (
              <span className={css.quarantineBadge} data-testid="pipeline-patient-badge">
                Patient / Classified
              </span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className={css.ignoreBinBtn}
          data-testid="ignore-and-bin-btn"
          onClick={() => void onIgnoreAndBin(mail)}
        >
          Ignore &amp; Bin
        </button>
      </div>

      {/* 3-Engine Proposal Selector: Generative AI | Decision Model / Local ML | Plain Code / Rules */}
      <div className={css.engineStrip} data-testid="three-engine-selector">
        <div className={css.zoneLabel}>3-Engine Proposals</div>
        <div className={css.engineGrid} role="group" aria-label="Compare 3 engine proposals">
          {resolvedEngines.map((eng) => {
            const ready = eng.status === 'ready'
            return (
              <button
                key={eng.engine}
                type="button"
                className={`${css.engineCard} ${ready ? '' : css.engineCardIdle}`}
                aria-pressed={selectedEngine === eng.engine}
                disabled={!ready}
                data-testid={`engine-proposal-${eng.engine}`}
                onClick={() => applyEngineProposal(eng)}
              >
                <span className={css.engineTitle}>{eng.label}</span>
                <span className={css.engineMeta}>{summarizeEngineOption(eng)}</span>
              </button>
            )
          })}
        </div>
        {engineNotice ? (
          <div className={css.aiDraftNotice} data-testid="engine-applied-notice">
            {engineNotice}
          </div>
        ) : null}
      </div>

      {/* 1→5 Dashed Pipeline */}
      <div className={css.pipeline}>
        {/* Step 1 · File in NB */}
        <div className={css.step} data-testid="pipeline-step-1">
          <span className={css.stepNumber} aria-hidden="true">1</span>
          <div className={css.stepTitle}>File in NB</div>
          <div className={css.segmented} role="radiogroup" aria-label="Retention mode">
            {RETENTION_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                role="radio"
                aria-checked={draft.retention === opt.key}
                className={css.pill}
                onClick={() => handleSelectRetention(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {isIgnoreMode ? (
          <div className={css.collapsedNotice} data-testid="steps-2-4-collapsed">
            Steps 2–4 collapsed — Ignore keeps zero body, digest, or PDF (content-free tombstone + audit link only).
          </div>
        ) : (
          <>
            {/* Step 2 · Files & Data */}
            <div className={css.step} data-testid="pipeline-step-2">
              <span className={css.stepNumber} aria-hidden="true">2</span>
              <div className={css.stepTitle}>Files &amp; Data</div>
              {masked ? (
                <div className={css.attMeta} data-testid="masked-attachments-notice">
                  Attachments hidden until decrypted or released.
                </div>
              ) : attachments.length === 0 ? (
                <div className={css.attMeta}>No attachments detected.</div>
              ) : (
                <div className={css.attList}>
                  {attachments.map((att) => {
                    const currentAction = draft.attachmentActions[att.id] ?? 'dont_save'
                    return (
                      <div
                        key={att.id}
                        className={`${css.attRow} ${att.quarantined ? css.attRowQuarantined : ''}`}
                        data-testid={`pipeline-att-${att.name}`}
                      >
                        <div className={css.attTop}>
                          <span className={css.attName}>{att.name}</span>
                          <span className={css.attMeta}>{formatBytes(att.sizeBytes)}</span>
                          {att.quarantined ? (
                            <span className={css.quarantineBadge} data-testid={`att-quarantine-${att.name}`}>
                              <Icon name="lock" size={12} /> Quarantined
                            </span>
                          ) : att.passwordProtected ? (
                            <span className={css.passwordBadge} data-testid={`att-password-${att.name}`}>
                              <Icon name="lock" size={12} /> Password-protected PDF
                            </span>
                          ) : att.autoSkippedSignature ? (
                            <span className={css.attMeta}>Auto-skipped signature</span>
                          ) : !att.isPdf ? (
                            <span className={css.attMeta}>
                              Non-PDF ({att.mime.includes('word') ? 'DOCX' : att.mime.includes('sheet') || att.mime.includes('excel') ? 'XLSX' : 'Document'})
                            </span>
                          ) : null}
                        </div>
                        <div className={css.segmented} role="group" aria-label={`Action for ${att.name}`}>
                          {ATTACHMENT_ACTIONS.map((act) => {
                            const disabled = Boolean(act.comingSoon)
                              || (att.quarantined && act.key !== 'dont_save')
                              || (!att.isPdf && (act.key === 'save' || act.key === 'rename'))
                            return (
                              <button
                                key={act.key}
                                type="button"
                                className={css.pill}
                                disabled={disabled}
                                title={act.comingSoon ? `${act.label} (Coming soon)` : act.label}
                                aria-pressed={currentAction === act.key}
                                onClick={() => setDraft((prev) => ({
                                  ...prev,
                                  attachmentActions: { ...prev.attachmentActions, [att.id]: act.key },
                                }))}
                              >
                                {act.label}
                              </button>
                            )
                          })}
                        </div>
                        {currentAction === 'rename' ? (
                          <input
                            type="text"
                            className={css.input}
                            aria-label={`Rename ${att.name}`}
                            placeholder="YYYY-MM-DD Entity DocType.pdf"
                            value={draft.attachmentRenames[att.id] ?? att.name}
                            onChange={(e) => setDraft((prev) => ({
                              ...prev,
                              attachmentRenames: { ...prev.attachmentRenames, [att.id]: e.target.value },
                            }))}
                          />
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )}

              {hasSavedAttachment ? (
                <div className={css.subBox} data-testid="filing-target-box">
                  <div className={css.filingPickerHost}>
                    <FilingPicker
                      key={mail.id}
                      workspaces={tagOptions.map((t) => t.key)}
                      initialTarget={draft.filingTarget}
                      initialWorkspace={draft.workspaces[0] || tagOptions[0]?.key || 'Personal'}
                      initialCategory="Invoices & Receipts"
                      initialDocumentDate={extractDocumentDateIso(mail)}
                      initialEntity={deriveFilingEntity(mail)}
                      initialDocType={attachments.some((a) => !a.quarantined && a.isPdf) ? 'Statement' : 'Document'}
                      initialPasswordProtected={hasPasswordPdf}
                      submitLabel="Apply to filing draft"
                      submitStatusMessage="Filing destination applied to draft — click Do it! to propose & approve."
                      onChange={handleFilingPickerChange}
                      onPropose={handleFilingPickerChange}
                    />
                  </div>
                </div>
              ) : null}

              {hasPasswordPdf ? (
                <div className={css.subBox} data-testid="pdf-password-box">
                  <div className={css.attMeta}>Encrypted PDF — unlocked locally on Mac helper only (password never sent to server).</div>
                  <div className={css.inlineRow}>
                    <button
                      type="button"
                      className={css.secondaryBtn}
                      disabled
                      title="Local Mac PDF unlock coming soon"
                    >
                      Open PDF (Mac unlock coming soon)
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Step 3 · Place & Gmail (Separated NamBox vs Gmail) */}
            <div className={css.step} data-testid="pipeline-step-3">
              <span className={css.stepNumber} aria-hidden="true">3</span>
              <div className={css.stepTitle}>Place &amp; Gmail</div>
              <div className={css.splitGrid}>
                <div className={css.zone} data-testid="step-3-nambox">
                  <div className={css.zoneLabel}>NamBox</div>
                  <div className={css.segmented} role="group" aria-label="NamBox workspaces">
                    {tagOptions.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        className={css.pill}
                        aria-pressed={draft.workspaces.includes(opt.key)}
                        onClick={() => toggleWorkspace(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <label className={css.inlineRow}>
                    <span className={css.attMeta}>Department</span>
                    <select
                      className={css.select}
                      aria-label="Department"
                      value={draft.department}
                      onChange={(e) => setDraft((prev) => ({ ...prev, department: e.target.value }))}
                    >
                      {DEFAULT_DEPARTMENTS.map((dept) => (
                        <option key={dept} value={dept}>{dept}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className={css.zone} data-testid="step-3-gmail">
                  <div className={css.zoneLabel}>Gmail</div>
                  <div className={css.segmented} role="group" aria-label="Gmail labels">
                    {allGmailLabels.map((lbl) => (
                      <button
                        key={lbl}
                        type="button"
                        className={css.pill}
                        aria-pressed={draft.gmailLabels.includes(lbl)}
                        onClick={() => toggleGmailLabel(lbl)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div className={css.inlineRow}>
                    <input
                      type="text"
                      className={css.input}
                      aria-label="Add Gmail label"
                      placeholder="+ Label"
                      value={newGmailLabel}
                      onChange={(e) => setNewGmailLabel(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomGmailLabel() } }}
                    />
                    <button type="button" className={css.secondaryBtn} onClick={addCustomGmailLabel}>Add</button>
                  </div>
                  <label className={css.inlineRow}>
                    <input
                      type="checkbox"
                      checked={draft.removeInbox}
                      onChange={(e) => setDraft((prev) => ({ ...prev, removeInbox: e.target.checked }))}
                    />
                    <span>Remove Inbox</span>
                  </label>
                </div>
              </div>
            </div>

            {/* Step 4 · Triage */}
            <div className={css.step} data-testid="pipeline-step-4">
              <span className={css.stepNumber} aria-hidden="true">4</span>
              <div className={css.stepTitle}>Triage</div>
              <div className={css.inlineRow} style={{ marginBottom: 6 }}>
                <div className={css.segmented} role="radiogroup" aria-label="Priority">
                  {PRIORITIES.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      role="radio"
                      aria-checked={draft.priority === p.key}
                      className={css.pill}
                      onClick={() => setDraft((prev) => ({ ...prev, priority: p.key }))}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <select
                  className={css.select}
                  aria-label="Stage"
                  value={draft.stage}
                  onChange={(e) => setDraft((prev) => ({ ...prev, stage: e.target.value as TriageStage }))}
                >
                  <option value="inbox">Inbox</option>
                  <option value="needs_action">Needs Action</option>
                  <option value="waiting">Waiting</option>
                  <option value="scheduled">Scheduled</option>
                  <option value="done">Done</option>
                </select>
                {draft.stage === 'waiting' ? (
                  <input
                    type="text"
                    className={css.input}
                    aria-label="Waiting on"
                    placeholder="Waiting on…"
                    value={draft.waitingOn}
                    onChange={(e) => setDraft((prev) => ({ ...prev, waitingOn: e.target.value }))}
                  />
                ) : null}
              </div>
              <div className={css.inlineRow}>
                <div className={css.segmented} role="group" aria-label="Tags">
                  {allTagChips.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={css.pill}
                      aria-pressed={draft.tags.includes(tag)}
                      onClick={() => toggleTag(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  className={css.input}
                  aria-label="Add tag"
                  placeholder="+ Add tag"
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomTag() } }}
                />
                <button type="button" className={css.secondaryBtn} onClick={addCustomTag}>+ Add</button>
              </div>
            </div>
          </>
        )}

        {/* Step 5 · Action (5A Exclusive Disposition + 5B Multi-select Follow-Ups) */}
        <div className={css.step} data-testid="pipeline-step-5">
          <span className={css.stepNumber} aria-hidden="true">5</span>
          <div className={css.stepTitle}>Action</div>

          <div className={css.zoneLabel} style={{ marginBottom: 4 }}>5A · Gmail Disposition</div>
          <div className={css.segmented} role="radiogroup" aria-label="Gmail disposition" data-testid="step-5a-disposition">
            {DISPOSITIONS.map((d) => {
              const lockedByIgnore = isIgnoreMode && d.key !== 'bin'
              return (
                <button
                  key={d.key}
                  type="button"
                  role="radio"
                  disabled={Boolean(d.comingSoon) || lockedByIgnore}
                  title={
                    d.comingSoon
                      ? `${d.label} (Coming soon)`
                      : lockedByIgnore
                        ? 'Ignore mode locks Gmail disposition to Bin (zero body retained)'
                        : d.label
                  }
                  aria-checked={draft.disposition === d.key}
                  className={css.pill}
                  onClick={() => {
                    preIgnoreDispositionRef.current = d.key
                    setDraft((prev) => ({ ...prev, disposition: d.key }))
                  }}
                >
                  {d.label}
                </button>
              )
            })}
          </div>

          {showTrustedWarning ? (
            <div className={css.warningBox} role="note" data-testid="trusted-sender-warning">
              Trusted sender guard: verify this message has no transactional anchor before moving to {draft.disposition === 'spam' ? 'Spam' : 'Bin'}.
            </div>
          ) : null}

          <div className={css.zoneLabel} style={{ marginTop: 10, marginBottom: 4 }}>5B · Follow-Up Actions</div>
          <div className={css.segmented} role="group" aria-label="Follow-up actions" data-testid="step-5b-followups">
            {FOLLOW_UPS.map((f) => {
              const active = f.key === 'patient_classified'
                ? isPatientClassified
                : draft.followUps.includes(f.key)
              const blockedByPhi = isPatientClassified && (f.key === 'reply_all' || f.key === 'draft')
              return (
                <button
                  key={f.key}
                  type="button"
                  className={`${css.pill} ${f.danger ? css.pillDanger : ''}`}
                  aria-pressed={active}
                  disabled={Boolean(f.comingSoon) || blockedByPhi}
                  title={
                    f.comingSoon
                      ? `${f.label} (Coming soon)`
                      : blockedByPhi
                        ? 'Disabled on Patient / Classified mail to prevent plaintext draft storage'
                        : f.label
                  }
                  data-testid={`followup-${f.key}`}
                  onClick={() => toggleFollowUp(f.key)}
                >
                  {f.label}
                </button>
              )
            })}
          </div>

          {/* Inline micro-forms expanded ONLY when active (and never on Patient / Classified mail) */}
          {!isPatientClassified && (draft.followUps.includes('reply_all') || draft.followUps.includes('draft')) ? (
            <div className={css.subBox} data-testid="microform-reply">
              <textarea
                className={css.textarea}
                aria-label="Reply draft"
                placeholder="Draft reply (saved as approval-gated proposal)…"
                value={draft.replyText}
                onChange={(e) => setDraft((prev) => ({ ...prev, replyText: e.target.value }))}
              />
            </div>
          ) : null}
        </div>
      </div>

      {/* Dual comment boxes: Internal Remark vs AI Instruction (draft only) */}
      <div className={css.commentGrid}>
        <label className={css.commentBox}>
          <span className={css.zoneLabel}>Internal Remark (saved to record)</span>
          <textarea
            className={css.textarea}
            aria-label="Internal Remark"
            placeholder="Private note stored on this canonical record…"
            value={draft.internalRemark}
            onChange={(e) => setDraft((prev) => ({ ...prev, internalRemark: e.target.value }))}
          />
        </label>
        <div className={css.commentBox}>
          <span className={css.zoneLabel}>AI Instruction (draft only · never auto-executes)</span>
          <textarea
            className={css.textarea}
            aria-label="AI Instruction"
            placeholder="Ask AI to revise this draft proposal…"
            value={draft.aiInstruction}
            onChange={(e) => setDraft((prev) => ({ ...prev, aiInstruction: e.target.value }))}
          />
          <div className={css.inlineRow}>
            <button
              type="button"
              className={css.secondaryBtn}
              disabled={revisingAi || !draft.aiInstruction.trim()}
              onClick={() => void handleAiInstruction()}
            >
              {revisingAi ? 'Revising…' : 'Revise draft'}
            </button>
          </div>
          {aiDraftStatus ? (
            <div className={css.aiDraftNotice} data-testid="ai-draft-notice">{aiDraftStatus}</div>
          ) : null}
        </div>
      </div>

      {/* Partial-failure idempotent retry banner — bound strictly to this mailId (CR #53) */}
      {visibleFailedStep ? (
        <div className={css.retryBanner} role="alert" data-testid="partial-failure-retry">
          <span>
            Step failed ({visibleFailedStep.label}): {visibleFailedStep.error}
          </span>
          <div className={css.inlineRow}>
            {/send-as/i.test(visibleFailedStep.error) ? (
              <Link
                to="/settings"
                className={css.settingsLink}
                data-testid="configure-send-as-link"
              >
                Configure Send-As in Settings →
              </Link>
            ) : null}
            {onRetryFailedStep ? (
              <button
                type="button"
                className={css.secondaryBtn}
                onClick={() => void onRetryFailedStep(visibleFailedStep)}
              >
                Retry failed step
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Footer: Learn checkbox + Hazel preview + split [ Do it! ⌘↵ ▾ ] */}
      <div className={css.footer}>
        <div className={css.hazelRow}>
          <label className={css.inlineRow}>
            <input
              type="checkbox"
              checked={draft.learnRule}
              onChange={(e) => setDraft((prev) => ({ ...prev, learnRule: e.target.checked }))}
            />
            <span>Learn</span>
          </label>
          {draft.learnRule ? (
            <div className={css.hazelPreview} data-testid="hazel-rule-preview">
              {hazelPreview}
            </div>
          ) : null}
        </div>

        {filingInvalid ? (
          <div className={css.retryBanner} role="alert" data-testid="filing-invalid-notice">
            <span>{draft.filingError || 'Fix the filing destination in Step 2 before approving.'}</span>
          </div>
        ) : null}

        <div className={css.footerActions}>
          <span className={css.attMeta}>Zero AI calls on approval</span>
          <div className={css.splitBtnWrap}>
            <button
              type="button"
              className={css.doItBtn}
              disabled={filingInvalid}
              data-testid="do-it-btn"
              onClick={() => {
                if (!filingInvalid) void onCommit(mail, draft)
              }}
            >
              Do it! <span className="nb-kbd-hint">⌘↵</span>
            </button>
            <button
              type="button"
              className={css.doItMenuBtn}
              aria-label="More commit actions"
              aria-expanded={menuOpen}
              data-testid="do-it-menu-btn"
              onClick={() => setMenuOpen((o) => !o)}
            >
              ▾
            </button>

            {menuOpen ? (
              <div className={css.dropdown} role="menu" data-testid="do-it-dropdown">
                <button
                  type="button"
                  role="menuitem"
                  className={css.dropdownItem}
                  disabled={filingInvalid}
                  onClick={() => {
                    if (filingInvalid) return
                    setMenuOpen(false)
                    void onCommit(mail, draft, { advanceNext: true })
                  }}
                >
                  Do it &amp; Next
                </button>
                {eligibleSimilar.length > 0 && onApplySimilar ? (
                  <button
                    type="button"
                    role="menuitem"
                    className={css.dropdownItem}
                    data-testid="apply-similar-btn"
                    onClick={() => {
                      setMenuOpen(false)
                      void onApplySimilar(eligibleSimilar, draft)
                    }}
                  >
                    Apply to {eligibleSimilar.length} similar ({activePrimaryWorkspace || 'no workspace'})
                  </button>
                ) : null}
                {onSaveDraft ? (
                  <button
                    type="button"
                    role="menuitem"
                    className={css.dropdownItem}
                    onClick={() => {
                      setMenuOpen(false)
                      void onSaveDraft(mail, draft)
                    }}
                  >
                    Save draft
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className={`${css.dropdownItem} ${css.dropdownDanger}`}
                  data-testid="delete-forever-menu-item"
                  onClick={() => {
                    setMenuOpen(false)
                    setDeleteModalOpen(true)
                  }}
                >
                  Delete forever…
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Single-item explicit confirmation modal for Delete forever… */}
      {deleteModalOpen ? (
        <div className={css.modalBackdrop} role="dialog" aria-modal="true" aria-label="Confirm permanent deletion" data-testid="delete-forever-modal">
          <div className={css.modal}>
            <h3 style={{ margin: 0, fontSize: 16 }}>Delete this single mail forever?</h3>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)' }}>
              <strong>{title}</strong> will be permanently deleted from Gmail after approval.
              This action is strictly single-item and cannot be undone.
            </p>
            <div className={css.inlineRow} style={{ justifyContent: 'flex-end' }}>
              <button type="button" className={css.secondaryBtn} onClick={() => setDeleteModalOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className={css.dangerBtn}
                data-testid="confirm-delete-forever-btn"
                onClick={() => {
                  setDeleteModalOpen(false)
                  void onDeleteForever(mail)
                }}
              >
                Delete forever
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
