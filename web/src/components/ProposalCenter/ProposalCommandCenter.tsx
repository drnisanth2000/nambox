// Round-2 UI Cleanup & GB4 (V2-36): Clean Right Action Panel matching frozen production mockups 1:1.
// Architecture:
//   1. Pinned White Header: Pastel icon tile + Subject/Sender/Time + compact Patient lock pill + 5 colorful Prime Actions + Collapse
//   2. Pinned White Tabs Bar: Left = horizontal AI | ML | Plain Code tabs; Right = Proposal | Attachments segmented toggle
//   3. Scrollable #EEF3FA Body:
//      - Proposal tab: Warm cream Suggested Plan spotlight (with inline Ask AI to revise + TransparencyAccordion),
//        Card 1 (File in NB), Card 2 (Attachment with Edit path collapsed by default & Local Drive),
//        Card 3 (Follow-Up Reply/All + compact Gmail Disposition), Card 4 (Categorisation compact 1-line bar by default)
//      - Attachments tab: 2-col Key Points & Quick Actions + Attachment Filing & Transparency card
//   4. Pinned White Footer (flex-shrink: 0, zero overlap): Learn rule preview + Zero AI calls on approval + Do this for all N | Approve | Approve & Next
// Strictly zero AI calls in the approval/commit path. Zero Gmail "delete attachment" actions.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FacetOption, FilingTarget, RecordView } from '../../api/contract'
import { labelsOfMailRecord } from '../../api/mailV2'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import { formatLocalTime } from '../../ui/formatTime'
import { FilingPicker, type FilingProposalDraft } from '../FilingPicker'
import { TagChipInput } from '../TagChipInput/TagChipInput'
import { AttachmentsSubTab } from './AttachmentsSubTab'
import { TransparencyAccordion } from './TransparencyAccordion'
import {
  buildHazelRulePreview,
  deriveFilingDocType,
  deriveIndiaFy,
  extractAttachments,
  extractDocumentDateIso,
  formatBytes,
  type AttachmentAction,
  type CustomCodebookRule,
  type EngineProposalOption,
  type FollowUpAction,
  type GmailDisposition,
  type PartialFailureStep,
  type PriorityLevel,
  type ProposalDraftState,
  type ProposalEngineKey,
  type ReplySendMode,
  type RetentionMode,
  type SimilarMailRef,
  type TriageStage,
} from './types'
import css from './ProposalCommandCenter.module.css'

export interface ProposalCommandCenterProps {
  mail: RecordView
  tagOptions: FacetOption[]
  gmailLabelsAvailable?: string[]
  sendAsAddresses?: readonly string[]
  similarMails?: SimilarMailRef[]
  engineProposals?: readonly EngineProposalOption[]
  isPatientClassified?: boolean
  /** True when the record is held or un-decrypted PHI — masks metadata and suppresses attachments/FilingPicker. */
  masked?: boolean
  trustedSender?: boolean
  customCodebookTerms?: readonly CustomCodebookRule[]
  onAddCustomCodebookTerm?: (term: string, token: string) => void | Promise<void>
  onTogglePatient?: (classified: boolean) => void | Promise<void>
  onIgnoreAndBin: (mail: RecordView) => void | Promise<void>
  onCommit: (mail: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) => void | Promise<void>
  onApplySimilar?: (refs: SimilarMailRef[], draft: ProposalDraftState) => void | Promise<void>
  onSaveDraft?: (mail: RecordView, draft: ProposalDraftState) => void | Promise<void>
  onDeleteForever: (mail: RecordView) => void | Promise<void>
  /** Optional AI Instruction handler — strictly returns a revised draft only, never executes. */
  onReviseDraftWithAi?: (mail: RecordView, draft: ProposalDraftState, instruction: string) => Promise<Partial<ProposalDraftState>>
  /** Optional Re-summarize handler — strictly returns summary text only, never executes. */
  onResummarize?: (mail: RecordView, draft: ProposalDraftState) => Promise<string>
  /** Optional Re-draft reply handler — strictly returns reply text only, never executes. */
  onRedraft?: (mail: RecordView, draft: ProposalDraftState) => Promise<string>
  failedStep?: PartialFailureStep | null
  onRetryFailedStep?: (step: PartialFailureStep) => void | Promise<void>
  /** Incrementing counter to trigger Approve via Cmd+Enter from Inbox keyboard handler. */
  commitTrigger?: number
  /** Optional unified panel header metadata (rendered seamlessly inside the panel frame). */
  panelTitle?: string
  panelSender?: string
  panelTimeIso?: string
  onCollapsePanel?: () => void
  hideCollapseButton?: boolean
  /** Optional study/suggestion slot rendered inside the scrollable body when applicable. */
  topBodySlot?: ReactNode
}

const RETENTION_OPTIONS: Array<{ key: RetentionMode; label: string }> = [
  { key: 'ignore', label: 'Ignore' },
  { key: 'one_liner', label: 'Expand' },
  { key: 'summary_points', label: 'Summary' },
  { key: 'full_mail', label: 'Full mail' },
]

const ATTACHMENT_ACTIONS: Array<{ key: AttachmentAction; label: string; colorClass: string; comingSoon?: boolean }> = [
  { key: 'save', label: 'Save', colorClass: 'pillSolidBlue' },
  { key: 'save_summary', label: 'Save + Summary', colorClass: 'pillSolidTeal' },
  { key: 'digest', label: 'Digest', colorClass: 'pillNeutral', comingSoon: true },
  { key: 'dont_save', label: "Don't save", colorClass: 'pillNeutral' },
  { key: 'rename', label: 'Rename', colorClass: 'pillAmber' },
]

const DEFAULT_ENGINE_SLOTS: ReadonlyArray<{ engine: ProposalEngineKey; label: string }> = [
  { engine: 'ai', label: 'AI' },
  { engine: 'ml', label: 'ML' },
  { engine: 'rules', label: 'Plain Code' },
]

const REPLY_SEND_MODES: ReadonlyArray<{ key: ReplySendMode; label: string }> = [
  { key: 'save_draft', label: 'Save Draft' },
  { key: 'send', label: 'Send' },
  { key: 'leave_it', label: 'Leave it' },
]

const COMPACT_FOLLOW_UPS: ReadonlyArray<{ key: FollowUpAction; label: string; comingSoon?: boolean }> = [
  { key: 'reply_all', label: 'Reply/All' },
  { key: 'forward', label: 'Forward', comingSoon: true },
  { key: 'draft', label: 'Draft' },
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
    if (existing) {
      return {
        ...existing,
        label: slot.label,
      }
    }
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

const DISPOSITIONS: Array<{ key: GmailDisposition; label: string }> = [
  { key: 'archive', label: 'Archive' },
  { key: 'keep', label: 'Keep' },
  { key: 'bin', label: 'Bin' },
]

const DEFAULT_DEPARTMENTS = ['General', 'Finance & Tax', 'Clinic Care', 'Operations', 'Family']
const DEFAULT_TAG_SUGGESTIONS = ['Invoices', 'Follow-Up', 'Receipts', 'Waiting']
const DEFAULT_NB_LABELS = ['Action Needed', 'Reference', 'Tax FY', 'Clinic Admin']

function deriveInitialSummary(mail: RecordView, masked: boolean): string {
  if (masked) return ''
  const kept = typeof mail.current.fields.kept_summary === 'string' ? mail.current.fields.kept_summary.trim() : ''
  if (kept) return kept
  const body = (mail.current.body ?? '').replace(/\s+/g, ' ').trim()
  if (!body) return ''
  return body.length > 220 ? `${body.slice(0, 220)}…` : body
}

function deriveInitialReplyDraft(mail: RecordView, isPatientClassified: boolean, masked: boolean): string {
  if (isPatientClassified || masked) return ''
  return typeof mail.current.fields.draft_reply === 'string' ? mail.current.fields.draft_reply : ''
}

function initialDraftFor(
  mail: RecordView,
  isPatientClassified: boolean,
  masked: boolean,
  sendAsAddresses: readonly string[],
): ProposalDraftState {
  const attachments = masked ? [] : extractAttachments(mail)
  const attachmentActions: Record<string, AttachmentAction> = {}
  for (const att of attachments) {
    attachmentActions[att.id] = att.quarantined || att.autoSkippedSignature || !att.isPdf ? 'dont_save' : 'save'
  }
  const existingWorkspaces = Array.isArray(mail.current.fields.workspace_tags)
    ? (mail.current.fields.workspace_tags as string[])
    : []
  const existingLabels = labelsOfMailRecord(mail)
  const existingNbLabels = Array.isArray(mail.current.fields.nb_labels)
    ? (mail.current.fields.nb_labels as string[])
    : []
  const fy = deriveIndiaFy(mail)
  const initialReply = deriveInitialReplyDraft(mail, isPatientClassified, masked)
  const initialFollowUps: FollowUpAction[] = []
  if (isPatientClassified) initialFollowUps.push('patient_classified')
  if (initialReply.trim().length > 0 && !isPatientClassified) initialFollowUps.push('reply_all')
  const senderAddr = masked ? '' : (typeof mail.current.fields.sender === 'string' ? mail.current.fields.sender : '')
  const hasInitialPasswordPdf = attachments.some((a) => a.passwordProtected)

  return {
    retention: 'summary_points',
    includeFileInNb: true,
    editableSummary: deriveInitialSummary(mail, masked),
    attachmentActions,
    attachmentRenames: {},
    includeAttachment: attachments.length > 0,
    filingTarget: hasInitialPasswordPdf ? 'mac' : 'both',
    filingFolder: `${existingWorkspaces[0] || 'Personal'}/${fy}/Invoices & Receipts`,
    separateLocalPath: false,
    localFilingFolder: '',
    includeCategorisation: true,
    workspaces: existingWorkspaces,
    department: typeof mail.current.fields.department === 'string' ? mail.current.fields.department : 'General',
    gmailLabels: existingLabels,
    nbLabels: existingNbLabels,
    removeInbox: false,
    priority: 'normal',
    stage: 'inbox',
    waitingOn: '',
    tags: [],
    disposition: 'archive',
    includeFollowUp: initialReply.trim().length > 0,
    followUps: initialFollowUps,
    replyText: initialReply,
    replySendMode: 'save_draft',
    replyFrom: sendAsAddresses[0] ?? '',
    replyTo: senderAddr,
    forwardTo: '',
    taskTitle: '',
    snoozeUntil: '',
    snoozeDate: '',
    snoozeTime: '09:00',
    snoozeNote: '',
    calendarSummary: '',
    calendarDate: '',
    calendarTime: '10:00',
    markUnread: false,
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

function buildSuggestedPlanSentence(
  draft: ProposalDraftState,
  attachmentsCount: number,
  tagOptions: readonly FacetOption[],
  isCapture: boolean,
): string {
  const parts: string[] = []
  if (draft.retention === 'ignore') {
    return 'Ignore content (zero body retained) and move to Bin (30-day safety net).'
  }
  const wsNames = draft.workspaces
    .map((k) => tagOptions.find((o) => o.key === k)?.label ?? k)
    .join(', ')
  if (wsNames) {
    parts.push(`File in ${wsNames}`)
  } else {
    parts.push(isCapture ? 'Triage Quick Capture note' : 'Keep an editable summary in NamBox')
  }
  if (attachmentsCount > 0 && draft.includeAttachment !== false) {
    const dest = draft.filingTarget === 'both'
      ? 'Google Drive + Local Drive'
      : draft.filingTarget === 'gdrive'
        ? 'Google Drive'
        : 'Local Drive'
    parts.push(`save ${attachmentsCount} attachment${attachmentsCount === 1 ? '' : 's'} to ${dest}`)
  }
  if (!isCapture && draft.replyText.trim()) {
    parts.push(draft.replySendMode === 'send' ? 'queue reply for approval' : 'save a reply draft')
  }
  const dispText: Record<GmailDisposition, string> = {
    keep: 'keep in Inbox',
    archive: 'then archive',
    bin: 'then move to Bin (30d)',
    spam: 'then report spam',
  }
  parts.push(dispText[draft.disposition])
  return `${parts.join(', ')}.`
}

export function ProposalCommandCenter({
  mail,
  tagOptions,
  gmailLabelsAvailable = ['Invoices', 'Receipts', 'Clinic', 'Follow-Up'],
  sendAsAddresses = [],
  similarMails = [],
  engineProposals,
  isPatientClassified = false,
  masked = false,
  trustedSender = false,
  customCodebookTerms,
  onAddCustomCodebookTerm,
  onTogglePatient,
  onIgnoreAndBin,
  onCommit,
  onApplySimilar,
  onSaveDraft,
  onDeleteForever,
  onReviseDraftWithAi,
  onResummarize,
  onRedraft,
  failedStep = null,
  onRetryFailedStep,
  commitTrigger = 0,
  panelTitle,
  panelSender,
  panelTimeIso,
  onCollapsePanel,
  hideCollapseButton = false,
  topBodySlot,
}: ProposalCommandCenterProps) {
  const isCapture = mail.kind === 'note' && mail.current.fields.record_kind === 'capture'
  const attachments = useMemo(() => (masked ? [] : extractAttachments(mail)), [mail, masked])
  const resolvedEngines = useMemo(() => resolveEngineProposals(engineProposals), [engineProposals])
  const [draft, setDraft] = useState<ProposalDraftState>(
    () => initialDraftFor(mail, isPatientClassified, masked, sendAsAddresses),
  )
  const [selectedEngine, setSelectedEngine] = useState<ProposalEngineKey | null>(() => {
    const firstReady = resolveEngineProposals(engineProposals).find((e) => e.status === 'ready')
    return firstReady?.engine ?? null
  })
  const [activeSubTab, setActiveSubTab] = useState<'proposal' | 'attachments'>('proposal')
  const [engineNotice, setEngineNotice] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [primePopover, setPrimePopover] = useState<'snooze' | 'calendar' | null>(null)
  const [primeNotice, setPrimeNotice] = useState<string | null>(null)
  // Frozen mockup defaults: Edit path & Categorisation start COLLAPSED for clean progressive disclosure!
  const [editPathOpen, setEditPathOpen] = useState(false)
  const [categorisationExpanded, setCategorisationExpanded] = useState(false)
  const [reviseOpen, setReviseOpen] = useState(false)
  // Local-only PDF unlock password — NEVER persisted to draft, localStorage, or server (V2-25)
  const [localPdfPassword, setLocalPdfPassword] = useState('')
  const [showPdfPassword, setShowPdfPassword] = useState(false)
  const [localCodebookTerms, setLocalCodebookTerms] = useState<CustomCodebookRule[]>([])
  const [newGmailLabel, setNewGmailLabel] = useState('')
  const [aiDraftStatus, setAiDraftStatus] = useState<string | null>(null)
  const [revisingAi, setRevisingAi] = useState(false)
  const [resummarizing, setResummarizing] = useState(false)
  const [redrafting, setRedrafting] = useState(false)
  const aiInstructionRef = useRef<HTMLInputElement | null>(null)
  const prevMaskedRef = useRef(masked)

  const preIgnoreDispositionRef = useRef<GmailDisposition>('archive')
  const lastEngineTagsRef = useRef<string[]>([])
  const lastHandledTrigger = useRef(commitTrigger)
  const activeMailIdRef = useRef(mail.id)
  activeMailIdRef.current = mail.id

  useEffect(() => {
    const nextDraft = initialDraftFor(mail, isPatientClassified, masked, sendAsAddresses)
    setDraft(nextDraft)
    preIgnoreDispositionRef.current = nextDraft.disposition
    lastEngineTagsRef.current = []
    prevMaskedRef.current = masked
    const firstReady = resolveEngineProposals(engineProposals).find((e) => e.status === 'ready')
    setSelectedEngine(firstReady?.engine ?? null)
    setActiveSubTab('proposal')
    setEngineNotice(null)
    setMenuOpen(false)
    setDeleteModalOpen(false)
    setPrimePopover(null)
    setPrimeNotice(null)
    setEditPathOpen(false)
    setCategorisationExpanded(false)
    setReviseOpen(false)
    setLocalPdfPassword('')
    setShowPdfPassword(false)
    setAiDraftStatus(null)
    setRevisingAi(false)
    setResummarizing(false)
    setRedrafting(false)
  }, [mail.id])

  // CR #5067388395: Keep draft.replyFrom in sync when sendAsAddresses finishes loading asynchronously.
  useEffect(() => {
    if (!sendAsAddresses || sendAsAddresses.length === 0) return
    setDraft((prev) => {
      if (prev.replyFrom && sendAsAddresses.includes(prev.replyFrom)) return prev
      return { ...prev, replyFrom: sendAsAddresses[0] ?? prev.replyFrom }
    })
  }, [sendAsAddresses])

  // When fresh live engine proposals arrive (e.g. after "Run AI proposals"), highlight the first ready tab automatically.
  useEffect(() => {
    if (selectedEngine !== null) return
    const firstReady = resolvedEngines.find((e) => e.status === 'ready')
    if (firstReady) {
      setSelectedEngine(firstReady.engine)
    }
  }, [resolvedEngines, selectedEngine])

  useEffect(() => {
    if (prevMaskedRef.current && !masked) {
      const fresh = initialDraftFor(mail, isPatientClassified, false, sendAsAddresses)
      setDraft((prev) => ({
        ...prev,
        attachmentActions: fresh.attachmentActions,
        includeAttachment: fresh.includeAttachment,
        editableSummary: prev.editableSummary || fresh.editableSummary,
        replyTo: prev.replyTo || fresh.replyTo,
      }))
    }
    prevMaskedRef.current = masked
  }, [masked, mail, isPatientClassified, sendAsAddresses])

  // V2-25: Deterministically wipe in-memory PDF password AND custom Codebook terms on logout/401/unmount.
  useEffect(() => {
    const wipeSensitive = () => {
      setLocalPdfPassword('')
      setShowPdfPassword(false)
      setLocalCodebookTerms([])
    }
    window.addEventListener('nambox:logout', wipeSensitive)
    window.addEventListener('nambox:unauthorized', wipeSensitive)
    return () => {
      wipeSensitive()
      window.removeEventListener('nambox:logout', wipeSensitive)
      window.removeEventListener('nambox:unauthorized', wipeSensitive)
    }
  }, [])

  const effectiveCodebookTerms = useMemo(
    () => [...(customCodebookTerms ?? []), ...localCodebookTerms],
    [customCodebookTerms, localCodebookTerms],
  )

  function applyEngineProposal(opt: EngineProposalOption) {
    if (opt.status !== 'ready') return
    setSelectedEngine(opt.engine)
    setDraft((prev) => {
      const prevEngineTags = lastEngineTagsRef.current
      const manualTags = prev.tags.filter((t) => !prevEngineTags.includes(t))
      const addedByEngine = opt.tags.filter((t) => !manualTags.includes(t))
      lastEngineTagsRef.current = addedByEngine
      const nextTags = Array.from(new Set([...manualTags, ...addedByEngine]))
      if (opt.disposition && prev.retention === 'ignore') {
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
    setEngineNotice(`Loaded ${opt.label} proposal into draft — review and click Approve to commit.`)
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
        return { ...prev, followUps: nextFollowUps, replyText: '', includeFollowUp: false }
      }
      if (!isPatientClassified && has) {
        return { ...prev, followUps: prev.followUps.filter((f) => f !== 'patient_classified') }
      }
      return prev
    })
  }, [isPatientClassified])

  const sender = masked ? '' : (panelSender ?? (typeof mail.current.fields.sender === 'string' ? mail.current.fields.sender : ''))
  const title = masked
    ? (isPatientClassified ? 'Patient / Classified (encrypted)' : 'Held: possible patient mail')
    : (panelTitle ?? (typeof mail.current.fields.title === 'string' ? mail.current.fields.title : '(no subject)'))
  const timeDisplay = panelTimeIso ? formatLocalTime(panelTimeIso) : formatLocalTime(
    typeof mail.current.fields.sent_at === 'string'
      ? mail.current.fields.sent_at
      : typeof mail.current.fields.received_at === 'string'
        ? mail.current.fields.received_at
        : mail.current.created_at,
  )
  const hasQuarantined = attachments.some((a) => a.quarantined)
  const hasSavedAttachment = !masked && draft.includeAttachment !== false && attachments.some(
    (a) => !a.quarantined && a.isPdf && (
      draft.attachmentActions[a.id] === 'save'
      || draft.attachmentActions[a.id] === 'save_summary'
      || draft.attachmentActions[a.id] === 'rename'
    ),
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
  const isDuplicate = !masked && (
    mail.current.fields.is_duplicate === true
    || (typeof mail.current.fields.duplicate_of === 'string' && mail.current.fields.duplicate_of.trim().length > 0)
  )

  const singleWorkspaceAllowed = draft.workspaces.length <= 1
  const activePrimaryWorkspace = draft.workspaces[0] ?? ''
  const eligibleSimilar = singleWorkspaceAllowed
    ? similarMails.filter((s) => s.id !== mail.id && s.workspace === activePrimaryWorkspace)
    : []

  const visibleFailedStep = failedStep && failedStep.mailId === mail.id ? failedStep : null

  const activeEngineOption = useMemo(
    () => resolvedEngines.find((e) => e.engine === selectedEngine)
      ?? resolvedEngines.find((e) => e.status === 'ready')
      ?? resolvedEngines[0],
    [resolvedEngines, selectedEngine],
  )
  const confidencePct = typeof activeEngineOption?.confidence === 'number'
    ? Math.round(activeEngineOption.confidence * 100)
    : null
  const isHighConfidence = confidencePct !== null ? confidencePct >= 80 : activeEngineOption?.status === 'ready'
  const confidenceLabel = confidencePct !== null
    ? (isHighConfidence ? `High · ${confidencePct}%` : `Review · ${confidencePct}%`)
    : (isHighConfidence ? 'Ready' : 'Review')

  const suggestedPlanSentence = useMemo(
    () => buildSuggestedPlanSentence(draft, attachments.length, tagOptions, isCapture),
    [draft, attachments.length, tagOptions, isCapture],
  )
  const engineRationaleNote = useMemo(() => {
    const raw = activeEngineOption?.status === 'ready' ? activeEngineOption.rationale?.trim() : ''
    if (!raw || raw === suggestedPlanSentence) return null
    return raw
  }, [activeEngineOption, suggestedPlanSentence])

  const redactedPromptText = activeEngineOption?.redactedPrompt
    || (masked || isPatientClassified
      ? ''
      : `Preview of redacted prompt (no AI call sent yet):\nSubject: ${title}\nFrom: ${sender || '[SENDER]'}\nAttachments: ${attachments.map((a) => a.name).join(', ') || 'none'}\nTask: Suggest workspace, labels, filing folder, and disposition.`)
  const rawResponseText = activeEngineOption?.rawResponse
    || (activeEngineOption?.status === 'ready'
      ? JSON.stringify({
        engine: activeEngineOption.engine,
        workspaces: activeEngineOption.workspaces,
        tags: activeEngineOption.tags,
        disposition: activeEngineOption.disposition,
        rationale: activeEngineOption.rationale ?? null,
      }, null, 2)
      : 'No model run recorded for this message yet.')

  const attachmentKeyPoints = useMemo(() => {
    const pts: string[] = []
    const fy = deriveIndiaFy(mail)
    const docDate = extractDocumentDateIso(mail)
    if (draft.editableSummary?.trim()) {
      pts.push(draft.editableSummary.trim())
    }
    for (const att of attachments.slice(0, 3)) {
      pts.push(`${att.name} (${formatBytes(att.sizeBytes)})`)
    }
    pts.push(`Document date: ${docDate} → ${fy}`)
    if (hasPasswordPdf) {
      pts.push('Password-protected (unlocks locally on your device only)')
    }
    return pts
  }, [draft.editableSummary, attachments, mail, hasPasswordPdf])

  const replyAutoExpanded = !isPatientClassified && (
    draft.replyText.trim().length > 0
    || draft.followUps.includes('reply_all')
    || draft.followUps.includes('draft')
  )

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

  function toggleFollowUp(action: FollowUpAction) {
    if (action === 'patient_classified' && onTogglePatient) {
      void onTogglePatient(!isPatientClassified)
      return
    }
    setDraft((prev) => {
      const nextFollowUps = prev.followUps.includes(action)
        ? prev.followUps.filter((f) => f !== action)
        : [...prev.followUps, action]
      return {
        ...prev,
        followUps: nextFollowUps,
        includeFollowUp: nextFollowUps.some((f) => f === 'reply_all' || f === 'draft') || prev.replyText.trim().length > 0,
      }
    })
  }

  function toggleFilingDestination(which: 'gdrive' | 'mac', checked: boolean) {
    setDraft((prev) => {
      const hasGdrive = prev.filingTarget === 'gdrive' || prev.filingTarget === 'both'
      const hasMac = prev.filingTarget === 'mac' || prev.filingTarget === 'both'
      let nextGdrive = which === 'gdrive' ? checked : hasGdrive
      const nextMac = which === 'mac' ? checked : hasMac
      // MAJOR-2: Password-protected PDFs can never be routed to Google Drive without Local Drive.
      if (hasPasswordPdf && !nextMac) {
        return { ...prev, filingTarget: 'mac', includeAttachment: false }
      }
      if (!nextGdrive && !nextMac) {
        return { ...prev, includeAttachment: false }
      }
      if (hasPasswordPdf && nextGdrive && !nextMac) {
        nextGdrive = false
      }
      const nextTarget: FilingTarget =
        nextGdrive && nextMac ? 'both' : nextGdrive ? 'gdrive' : 'mac'
      return { ...prev, filingTarget: nextTarget, includeAttachment: true }
    })
  }

  function setFilingTargetDirect(target: FilingTarget) {
    const safeTarget: FilingTarget = hasPasswordPdf && target === 'gdrive' ? 'mac' : target
    setDraft((prev) => ({ ...prev, filingTarget: safeTarget, includeAttachment: true }))
  }

  async function handleAiInstruction(overrideInstruction?: string) {
    const instruction = (overrideInstruction ?? draft.aiInstruction).trim()
    if (!instruction || revisingAi || isPatientClassified || masked) return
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
      setAiDraftStatus('Draft updated — review and click Approve to commit (nothing executed).')
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setAiDraftStatus(err instanceof Error ? err.message : 'Could not revise draft right now.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) {
        setRevisingAi(false)
      }
    }
  }

  async function handleResummarize() {
    if (resummarizing || isPatientClassified || masked) return
    const targetMailId = mail.id
    setResummarizing(true)
    try {
      if (onResummarize) {
        const nextSummary = await onResummarize(mail, draft)
        if (activeMailIdRef.current === targetMailId) {
          setDraft((prev) => ({ ...prev, editableSummary: nextSummary }))
        }
      } else {
        const fallback = deriveInitialSummary(mail, masked)
        setDraft((prev) => ({ ...prev, editableSummary: fallback || `Summary for ${title}` }))
      }
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setAiDraftStatus(err instanceof Error ? err.message : 'Could not re-summarize right now.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) setResummarizing(false)
    }
  }

  async function handleRedraft() {
    if (redrafting || isPatientClassified || masked) return
    const targetMailId = mail.id
    setRedrafting(true)
    try {
      if (onRedraft) {
        const nextReply = await onRedraft(mail, draft)
        if (activeMailIdRef.current === targetMailId) {
          setDraft((prev) => ({
            ...prev,
            replyText: nextReply,
            includeFollowUp: true,
            followUps: prev.followUps.includes('reply_all') || prev.followUps.includes('draft')
              ? prev.followUps
              : [...prev.followUps, 'reply_all'],
          }))
        }
      } else {
        setDraft((prev) => ({
          ...prev,
          replyText: prev.replyText.trim()
            ? prev.replyText
            : `Thank you for your message regarding "${title}". I have received it and will follow up shortly.`,
          includeFollowUp: true,
          followUps: prev.followUps.includes('reply_all') || prev.followUps.includes('draft')
            ? prev.followUps
            : [...prev.followUps, 'reply_all'],
        }))
      }
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setAiDraftStatus(err instanceof Error ? err.message : 'Could not re-draft reply right now.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) setRedrafting(false)
    }
  }

  async function handleAddCodebookTerm(term: string, token: string) {
    if (onAddCustomCodebookTerm) {
      await onAddCustomCodebookTerm(term, token)
    }
    setLocalCodebookTerms((prev) => {
      if (prev.some((r) => r.term.toLowerCase() === term.toLowerCase())) return prev
      return [...prev, { term, token }]
    })
  }

  const allGmailLabels = Array.from(new Set([...gmailLabelsAvailable, ...draft.gmailLabels]))
  const filingTargetLabel = draft.filingTarget === 'both'
    ? 'Drive + Local'
    : draft.filingTarget === 'gdrive'
      ? 'Google Drive'
      : 'Local Drive'

  const categorisationParts: string[] = []
  categorisationParts.push(
    `Workspace: ${draft.workspaces.length ? draft.workspaces.map((k) => tagOptions.find((o) => o.key === k)?.label ?? k).join(', ') : 'None'}`,
  )
  if (draft.gmailLabels.length > 0) categorisationParts.push(`Gmail: ${draft.gmailLabels.join(', ')}`)
  if ((draft.nbLabels?.length ?? 0) > 0) categorisationParts.push(`NB: ${draft.nbLabels!.join(', ')}`)
  if (draft.tags.length > 0) categorisationParts.push(`Tags: ${draft.tags.join(', ')}`)
  if (draft.priority !== 'normal') categorisationParts.push(`Priority: ${draft.priority}`)
  const categorisationSummary = categorisationParts.join(' · ')

  const primaryAttachment = attachments.find((a) => !a.quarantined) ?? attachments[0] ?? null
  const primaryDocType = useMemo(() => deriveFilingDocType(mail, attachments), [mail, attachments])

  const filingPickerNode = hasSavedAttachment ? (
    <div className={css.filingPickerHost}>
      <FilingPicker
        key={mail.id}
        workspaces={tagOptions.map((t) => t.key)}
        initialTarget={draft.filingTarget}
        initialWorkspace={draft.workspaces[0] || tagOptions[0]?.key || 'Personal'}
        initialCategory="Invoices & Receipts"
        initialDocumentDate={extractDocumentDateIso(mail)}
        initialEntity={deriveFilingEntity(mail)}
        initialDocType={primaryDocType}
        initialPasswordProtected={hasPasswordPdf}
        submitLabel="Apply to filing draft"
        submitStatusMessage="Filing destination applied to draft — click Approve to propose & commit."
        onChange={handleFilingPickerChange}
        onPropose={handleFilingPickerChange}
      />
    </div>
  ) : null

  const transparencyNode = (
    <TransparencyAccordion
      mailId={mail.id}
      isPatientClassified={isPatientClassified}
      masked={masked}
      redactedPrompt={redactedPromptText}
      rawResponse={rawResponseText}
      customTerms={effectiveCodebookTerms}
      onAddCustomTerm={handleAddCodebookTerm}
      onRerunWithRedaction={() => handleAiInstruction('Re-run proposal with updated Codebook redaction')}
      rerunning={revisingAi}
    />
  )

  return (
    <section className={css.center} aria-label="Proposal Command Center" data-testid="proposal-command-center">
      {/* 1. Pinned White Panel Header matching frozen mockup 1:1 */}
      <div className={css.panelTopHeader}>
        <div className={css.panelIdentity}>
          <div className={css.panelIconTile} aria-hidden="true">
            <Icon name={attachments.length > 0 ? 'file' : 'mail'} size={18} strokeWidth={1.9} />
          </div>
          <div className={css.panelTitleWrap}>
            <h2 className={css.panelSubject}>{title}</h2>
            <div className={css.panelMetaRow}>
              <span className={css.panelMetaText}>
                {sender ? `${sender} · ${timeDisplay}` : timeDisplay}
              </span>
              {!isCapture && onTogglePatient ? (
                <button
                  type="button"
                  className={`${css.patientChip} ${isPatientClassified ? css.patientChipActive : ''}`}
                  aria-pressed={isPatientClassified}
                  data-testid="patient-classified-toggle"
                  onClick={() => void onTogglePatient(!isPatientClassified)}
                >
                  <Icon name="lock" size={11} />
                  <span>{isPatientClassified ? 'Patient / Classified' : 'Patient'}</span>
                </button>
              ) : null}
              {hasQuarantined ? (
                <span className={css.quarantineBadge} data-testid="pipeline-quarantine-badge">
                  <Icon name="lock" size={11} /> Quarantined
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className={css.panelHeaderRight}>
          {/* R15: 5 Colorful Pastel-Tile Prime Action Icons matching mockup */}
          <div className={css.primeBar} role="toolbar" aria-label="Prime actions" data-testid="prime-actions-bar">
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={Boolean(draft.markUnread)}
              data-testid="prime-action-unread"
              onClick={() => {
                setDraft((prev) => ({ ...prev, markUnread: !prev.markUnread }))
                setPrimeNotice(draft.markUnread ? 'Cleared Unread flag.' : 'Marked to keep Unread on approval.')
              }}
            >
              <span className={`${css.primeTile} ${css.tileBlue}`}><Icon name="mail" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelBlue}`}>Unread</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              data-testid="prime-action-delete"
              onClick={() => void onIgnoreAndBin(mail)}
            >
              <span className={`${css.primeTile} ${css.tileRed}`}><Icon name="trash" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelRed}`}>Delete</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={draft.disposition === 'spam'}
              data-testid="prime-action-spam"
              onClick={() => {
                setPrimeNotice('Report Spam requires approval via Bin (30d) safety net — nothing executed automatically.')
              }}
            >
              <span className={`${css.primeTile} ${css.tileAmber}`}><Icon name="alert" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelAmber}`}>Spam</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={primePopover === 'snooze'}
              data-testid="prime-action-snooze"
              onClick={() => setPrimePopover((p) => (p === 'snooze' ? null : 'snooze'))}
            >
              <span className={`${css.primeTile} ${css.tilePurple}`}><Icon name="clock" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelPurple}`}>Snooze</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={primePopover === 'calendar'}
              data-testid="prime-action-calendar"
              onClick={() => setPrimePopover((p) => (p === 'calendar' ? null : 'calendar'))}
            >
              <span className={`${css.primeTile} ${css.tileGreen}`}><Icon name="calendar" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelGreen}`}>Calendar</span>
            </button>
          </div>

          {!hideCollapseButton && onCollapsePanel ? (
            <button
              type="button"
              className={css.collapseIconBtn}
              aria-label="Collapse panel"
              title="Collapse panel"
              data-testid="inbox-panel-toggle"
              onClick={onCollapsePanel}
            >
              <Icon name="chevronRight" size={16} />
            </button>
          ) : null}
        </div>
      </div>

      {/* Snooze / Calendar popovers */}
      {primePopover === 'snooze' ? (
        <div className={css.primePopoverBar} data-testid="prime-snooze-popover">
          <div className={css.zoneLabel}>Snooze until (approval-gated)</div>
          <div className={css.inlineRow}>
            <input
              type="date"
              className={css.input}
              aria-label="Snooze date"
              value={draft.snoozeDate ?? ''}
              onChange={(e) => setDraft((prev) => ({
                ...prev,
                snoozeDate: e.target.value,
                snoozeUntil: e.target.value ? `${e.target.value}T${prev.snoozeTime || '09:00'}` : '',
              }))}
            />
            <input
              type="time"
              className={css.input}
              aria-label="Snooze time"
              value={draft.snoozeTime ?? '09:00'}
              onChange={(e) => setDraft((prev) => ({
                ...prev,
                snoozeTime: e.target.value,
                snoozeUntil: prev.snoozeDate ? `${prev.snoozeDate}T${e.target.value}` : '',
              }))}
            />
            <input
              type="text"
              className={css.input}
              aria-label="Snooze remark"
              placeholder="Remark / note…"
              value={draft.snoozeNote ?? ''}
              onChange={(e) => setDraft((prev) => ({ ...prev, snoozeNote: e.target.value }))}
            />
            <button type="button" className={css.secondaryBtn} onClick={() => setPrimePopover(null)}>Done</button>
          </div>
        </div>
      ) : null}

      {primePopover === 'calendar' ? (
        <div className={css.primePopoverBar} data-testid="prime-calendar-popover">
          <div className={css.zoneLabel}>Calendar event draft (approval-gated)</div>
          <div className={css.inlineRow}>
            <input
              type="text"
              className={css.input}
              aria-label="Calendar short summary"
              placeholder="Short summary…"
              value={draft.calendarSummary || title}
              onChange={(e) => setDraft((prev) => ({ ...prev, calendarSummary: e.target.value }))}
            />
            <input
              type="date"
              className={css.input}
              aria-label="Calendar date"
              value={draft.calendarDate ?? ''}
              onChange={(e) => setDraft((prev) => ({ ...prev, calendarDate: e.target.value }))}
            />
            <input
              type="time"
              className={css.input}
              aria-label="Calendar time"
              value={draft.calendarTime ?? '10:00'}
              onChange={(e) => setDraft((prev) => ({ ...prev, calendarTime: e.target.value }))}
            />
            <button type="button" className={css.secondaryBtn} onClick={() => setPrimePopover(null)}>Done</button>
          </div>
        </div>
      ) : null}

      {/* 2. Pinned Unified Tabs Bar: Left = AI | ML | Plain Code; Right = Proposal | Attachments */}
      <div className={css.unifiedTabsBar}>
        <div className={css.engineTabsRow} role="group" aria-label="Compare 3 engine proposals" data-testid="three-engine-selector">
          {resolvedEngines.map((eng) => {
            const ready = eng.status === 'ready'
            const isSelected = selectedEngine === eng.engine || (selectedEngine === null && eng.engine === 'ai')
            return (
              <button
                key={eng.engine}
                type="button"
                className={`${css.engineTab} ${isSelected ? css.engineTabActive : ''} ${ready ? '' : css.engineTabIdle}`}
                aria-pressed={selectedEngine === eng.engine}
                disabled={!ready}
                title={ready ? `Load ${eng.label} suggestion` : `${eng.label}: Not run yet — click Run AI proposals`}
                data-testid={`engine-proposal-${eng.engine}`}
                onClick={() => applyEngineProposal(eng)}
              >
                <span>{eng.label}</span>
                {ready ? <span className={css.engineReadyDot} aria-hidden="true" /> : null}
              </button>
            )
          })}
        </div>

        <div className={css.subTabsPillGroup} role="tablist" aria-label="Panel sections" data-testid="panel-subtabs">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'proposal'}
            className={`${css.subTabPill} ${activeSubTab === 'proposal' ? css.subTabPillActive : ''}`}
            data-testid="panel-subtab-proposal"
            onClick={() => setActiveSubTab('proposal')}
          >
            Proposal
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'attachments'}
            className={`${css.subTabPill} ${activeSubTab === 'attachments' ? css.subTabPillActive : ''}`}
            data-testid="panel-subtab-attachments"
            onClick={() => setActiveSubTab('attachments')}
          >
            <span>Attachments{attachments.length > 0 ? ` (${attachments.length})` : ''}</span>
          </button>
        </div>
      </div>

      {/* 3. Scrollable #EEF3FA Body */}
      <div className={css.scrollBody}>
        {primeNotice ? (
          <div className={css.statusBanner} role="status">{primeNotice}</div>
        ) : null}
        {engineNotice ? (
          <div className={css.statusBanner} role="status" data-testid="engine-applied-notice">{engineNotice}</div>
        ) : null}
        {topBodySlot}

        {activeSubTab === 'attachments' ? (
          <AttachmentsSubTab
            attachments={attachments}
            masked={masked}
            filingFolder={draft.filingFolder}
            filingTarget={draft.filingTarget}
            filingTargetLabel={filingTargetLabel}
            confidenceLabel={confidenceLabel}
            isHighConfidence={isHighConfidence}
            keyPoints={attachmentKeyPoints}
            attachmentActions={draft.attachmentActions}
            attachmentRenames={draft.attachmentRenames}
            hasPasswordPdf={hasPasswordPdf}
            localPdfPassword={localPdfPassword}
            showPdfPassword={showPdfPassword}
            editPathOpen={editPathOpen}
            onToggleEditPath={() => setEditPathOpen((v) => !v)}
            onChangeLocalPdfPassword={setLocalPdfPassword}
            onToggleShowPdfPassword={() => setShowPdfPassword((v) => !v)}
            onSetFilingTarget={setFilingTargetDirect}
            onSetAttachmentAction={(attId, action) => setDraft((prev) => ({
              ...prev,
              attachmentActions: { ...prev.attachmentActions, [attId]: action },
            }))}
            onSetAttachmentRename={(attId, nextName) => setDraft((prev) => ({
              ...prev,
              attachmentRenames: { ...prev.attachmentRenames, [attId]: nextName },
            }))}
            filingPickerNode={filingPickerNode}
            transparencyNode={transparencyNode}
          />
        ) : (
          <>
            {/* Warm Cream Spotlight Suggested Plan Card (#FEF8EC / #F3E2C2) */}
            <div className={css.spotlightCard} data-testid="suggested-plan-card">
              <div className={css.spotlightTop}>
                <div className={css.spotlightTitleGroup}>
                  <span className={css.spotlightTitle}>Suggested Plan</span>
                  <span
                    className={`${css.confidenceBadge} ${isHighConfidence ? '' : css.confidenceReview}`}
                    data-testid="suggested-plan-confidence"
                  >
                    {confidenceLabel}
                  </span>
                </div>
                <button
                  type="button"
                  className={css.askAiBtn}
                  disabled={isPatientClassified || masked}
                  aria-expanded={reviseOpen}
                  data-testid="ask-ai-revise-btn"
                  onClick={() => {
                    setReviseOpen((v) => !v)
                    setTimeout(() => aiInstructionRef.current?.focus(), 0)
                  }}
                >
                  Ask AI to revise
                </button>
              </div>

              <p className={css.spotlightSentence} data-testid="suggested-plan-sentence">
                {suggestedPlanSentence}
              </p>
              {engineRationaleNote ? (
                <p className={css.muted} data-testid="suggested-plan-engine-note" style={{ marginTop: 4, fontSize: 12 }}>
                  Engine note: {engineRationaleNote}
                </p>
              ) : null}

              {reviseOpen && !isPatientClassified && !masked ? (
                <div className={css.inlineReviseBox} data-testid="inline-ai-revise-box">
                  <input
                    ref={aiInstructionRef}
                    type="text"
                    className={css.input}
                    aria-label="AI Instruction"
                    placeholder="Tell AI how to adjust this plan (draft only — never executes)…"
                    value={draft.aiInstruction}
                    onChange={(e) => setDraft((prev) => ({ ...prev, aiInstruction: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleAiInstruction()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={css.approveBtn}
                    disabled={revisingAi || !draft.aiInstruction.trim()}
                    onClick={() => void handleAiInstruction()}
                  >
                    {revisingAi ? 'Revising…' : 'Revise draft'}
                  </button>
                </div>
              ) : null}

              {aiDraftStatus ? (
                <div className={css.aiDraftNotice} data-testid="ai-draft-notice">{aiDraftStatus}</div>
              ) : null}

              {isDuplicate ? (
                <div className={css.duplicateBanner} role="note" data-testid="duplicate-mail-banner">
                  <Icon name="alert" size={13} />
                  <span>Possible duplicate of an earlier message — verify before filing or replying.</span>
                </div>
              ) : null}

              {transparencyNode}
            </div>

            {/* Card 1 · ☑ File in NB */}
            <div className={css.whiteCard} data-testid="pipeline-step-1">
              <div className={css.cardHeaderRow}>
                <div className={css.cardTitleLeft}>
                  <label className={css.cardCheckLabel}>
                    <input
                      type="checkbox"
                      checked={draft.includeFileInNb !== false}
                      onChange={(e) => setDraft((prev) => ({ ...prev, includeFileInNb: e.target.checked }))}
                    />
                    <span>File in NB</span>
                  </label>
                  <div className={css.segmented} role="radiogroup" aria-label="Retention mode">
                    {RETENTION_OPTIONS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        role="radio"
                        aria-checked={draft.retention === opt.key}
                        className={`${css.pill} ${css.pillSolidBlueRadio}`}
                        onClick={() => handleSelectRetention(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                {!isIgnoreMode && !masked && !isPatientClassified ? (
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    disabled={resummarizing}
                    data-testid="resummarize-btn"
                    onClick={() => void handleResummarize()}
                  >
                    {resummarizing ? 'Summarizing…' : 'Re-summarize'}
                  </button>
                ) : null}
              </div>
              {!isIgnoreMode && !masked ? (
                <textarea
                  className={css.summaryTextarea}
                  rows={2}
                  aria-label="Editable summary"
                  data-testid="editable-summary-input"
                  placeholder="Editable summary saved to NamBox…"
                  value={draft.editableSummary ?? ''}
                  onChange={(e) => setDraft((prev) => ({ ...prev, editableSummary: e.target.value }))}
                />
              ) : null}
            </div>

            {isIgnoreMode ? (
              <div className={css.collapsedNotice} data-testid="steps-2-4-collapsed">
                Attachment &amp; Categorisation skipped — Ignore retains zero body or PDF and moves mail to Bin (30d).
              </div>
            ) : (
              <>
                {/* Card 2 · ☑ Attachment */}
                <div className={css.whiteCard} data-testid="pipeline-step-2">
                  <div className={css.cardHeaderRow}>
                    <div className={css.cardTitleLeft}>
                      <label className={css.cardCheckLabel}>
                        <input
                          type="checkbox"
                          checked={draft.includeAttachment !== false}
                          onChange={(e) => setDraft((prev) => ({ ...prev, includeAttachment: e.target.checked }))}
                        />
                        <span>Attachment</span>
                      </label>
                      {!masked && primaryAttachment ? (
                        <div className={css.attFileIdentity}>
                          <span className={`${css.fileTypeBadge} ${primaryAttachment.quarantined ? css.fileTypeQuarantine : primaryAttachment.isPdf ? css.fileTypePdf : css.fileTypeDoc}`}>
                            {primaryAttachment.quarantined ? 'LOCK' : primaryAttachment.isPdf ? 'PDF' : 'DOC'}
                          </span>
                          <span className={css.attName}>{primaryAttachment.name}</span>
                          <span className={css.attMeta}>· {formatBytes(primaryAttachment.sizeBytes)}</span>
                        </div>
                      ) : null}
                    </div>

                    {hasPasswordPdf ? (
                      <div className={css.inlinePasswordGroup} data-testid="pdf-password-box">
                        <span className={css.attMeta}>Password</span>
                        <div className={css.inlinePasswordInputWrap}>
                          <input
                            type={showPdfPassword ? 'text' : 'password'}
                            className={css.inlinePasswordInput}
                            aria-label="Local PDF password"
                            data-testid="local-pdf-password-input"
                            placeholder="••••••••"
                            autoComplete="off"
                            value={localPdfPassword}
                            onChange={(e) => setLocalPdfPassword(e.target.value)}
                          />
                          <button
                            type="button"
                            className={css.iconGhostBtn}
                            aria-label={showPdfPassword ? 'Hide password' : 'Show password'}
                            onClick={() => setShowPdfPassword((v) => !v)}
                          >
                            <Icon name={showPdfPassword ? 'eyeOff' : 'eye'} size={13} />
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {masked ? (
                    <div className={css.attMeta} data-testid="masked-attachments-notice">
                      Attachments hidden until decrypted or released.
                    </div>
                  ) : attachments.length === 0 ? (
                    <div className={css.attMeta}>No attachments detected on this email.</div>
                  ) : (
                    <>
                      {/* Path strip with [Edit path] RIGHT BESIDE IT */}
                      <div className={css.pathPreviewLine} data-testid="shared-filing-path-row">
                        <span className={css.pathCode}>
                          {filingTargetLabel} · {draft.filingFolder}
                        </span>
                        <button
                          type="button"
                          className={css.editPathBtn}
                          data-testid="edit-filing-path-btn"
                          onClick={() => setEditPathOpen((v) => !v)}
                        >
                          {editPathOpen ? 'Hide editor' : 'Edit path'}
                        </button>
                      </div>

                      {/* Destination pills (Google Drive | Local Drive) + Primary attachment colored action pills */}
                      {primaryAttachment ? (
                        <div className={css.attControlsBar} data-testid={`pipeline-att-${primaryAttachment.name}`}>
                          <div className={css.destPillsGroup} role="group" aria-label="Filing destinations">
                            <button
                              type="button"
                              className={`${css.destPill} ${css.destPillGreen} ${(draft.filingTarget === 'gdrive' || draft.filingTarget === 'both') ? css.destPillSelected : ''}`}
                              disabled={hasPasswordPdf && draft.filingTarget === 'mac'}
                              aria-pressed={draft.filingTarget === 'gdrive' || draft.filingTarget === 'both'}
                              onClick={() => toggleFilingDestination('gdrive', !(draft.filingTarget === 'gdrive' || draft.filingTarget === 'both'))}
                            >
                              <Icon name="check" size={12} strokeWidth={2.5} />
                              <span>Google Drive</span>
                            </button>
                            <button
                              type="button"
                              className={`${css.destPill} ${css.destPillBlue} ${(draft.filingTarget === 'mac' || draft.filingTarget === 'both') ? css.destPillSelected : ''}`}
                              aria-pressed={draft.filingTarget === 'mac' || draft.filingTarget === 'both'}
                              onClick={() => toggleFilingDestination('mac', !(draft.filingTarget === 'mac' || draft.filingTarget === 'both'))}
                            >
                              <Icon name="check" size={12} strokeWidth={2.5} />
                              <span>Local Drive</span>
                            </button>
                          </div>

                          <div className={css.segmented} role="group" aria-label={`Action for ${primaryAttachment.name}`}>
                            {ATTACHMENT_ACTIONS.map((act) => {
                              const currentAction = draft.attachmentActions[primaryAttachment.id] ?? 'dont_save'
                              const disabled = Boolean(act.comingSoon)
                                || (primaryAttachment.quarantined && act.key !== 'dont_save')
                                || (!primaryAttachment.isPdf && (act.key === 'save' || act.key === 'save_summary' || act.key === 'rename'))
                              return (
                                <button
                                  key={act.key}
                                  type="button"
                                  className={`${css.pill} ${css[act.colorClass] ?? ''}`}
                                  disabled={disabled}
                                  title={act.comingSoon ? `${act.label} (Coming soon)` : act.label}
                                  aria-pressed={currentAction === act.key}
                                  onClick={() => setDraft((prev) => ({
                                    ...prev,
                                    attachmentActions: { ...prev.attachmentActions, [primaryAttachment.id]: act.key },
                                  }))}
                                >
                                  {act.label}
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      ) : null}

                      {primaryAttachment && (draft.attachmentActions[primaryAttachment.id] === 'rename') ? (
                        <input
                          type="text"
                          className={css.input}
                          aria-label={`Rename ${primaryAttachment.name}`}
                          placeholder="YYYY-MM-DD Entity DocType.pdf"
                          value={draft.attachmentRenames[primaryAttachment.id] ?? primaryAttachment.name}
                          onChange={(e) => setDraft((prev) => ({
                            ...prev,
                            attachmentRenames: { ...prev.attachmentRenames, [primaryAttachment.id]: e.target.value },
                          }))}
                        />
                      ) : null}

                      {/* Additional attachments (e.g. quarantined .exe/.xlsm, DOCX/XLSX, 2nd PDF) */}
                      {attachments.length > 1 ? (
                        <div className={css.attList}>
                          {attachments.filter((a) => a.id !== primaryAttachment?.id).map((att) => {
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
                                      <Icon name="lock" size={11} /> Quarantined
                                    </span>
                                  ) : att.passwordProtected ? (
                                    <span className={css.passwordBadge} data-testid={`att-password-${att.name}`}>
                                      <Icon name="lock" size={11} /> Password-protected PDF
                                    </span>
                                  ) : att.autoSkippedSignature ? (
                                    <span className={css.attMeta}>Auto-skipped signature</span>
                                  ) : !att.isPdf ? (
                                    <span className={css.attMeta}>Non-PDF</span>
                                  ) : null}
                                </div>
                                <div className={css.segmented} role="group" aria-label={`Action for ${att.name}`}>
                                  {ATTACHMENT_ACTIONS.map((act) => {
                                    const disabled = Boolean(act.comingSoon)
                                      || (att.quarantined && act.key !== 'dont_save')
                                      || (!att.isPdf && (act.key === 'save' || act.key === 'save_summary' || act.key === 'rename'))
                                    return (
                                      <button
                                        key={act.key}
                                        type="button"
                                        className={`${css.pill} ${css[act.colorClass] ?? ''}`}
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
                              </div>
                            )
                          })}
                        </div>
                      ) : null}

                      {/* Collapsible FilingPicker + optional separate local path (hidden until [Edit path] clicked) */}
                      {hasSavedAttachment ? (
                        <div
                          className={css.subBox}
                          data-testid="filing-target-box"
                          hidden={!editPathOpen}
                          style={editPathOpen ? undefined : { display: 'none' }}
                        >
                          <label className={css.inlineRow} style={{ fontSize: 12 }}>
                            <input
                              type="checkbox"
                              checked={Boolean(draft.separateLocalPath)}
                              data-testid="separate-local-path-toggle"
                              onChange={(e) => setDraft((prev) => ({
                                ...prev,
                                separateLocalPath: e.target.checked,
                                localFilingFolder: e.target.checked ? (prev.localFilingFolder || prev.filingFolder) : '',
                              }))}
                            />
                            <span>Use separate local path</span>
                          </label>
                          {draft.separateLocalPath ? (
                            <input
                              type="text"
                              className={css.input}
                              aria-label="Separate Local Drive path"
                              data-testid="separate-local-path-input"
                              placeholder="Local Drive relative path…"
                              value={draft.localFilingFolder ?? ''}
                              onChange={(e) => setDraft((prev) => ({ ...prev, localFilingFolder: e.target.value }))}
                            />
                          ) : null}
                          {filingPickerNode}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </>
            )}

            {/* Card 3 · ☑ Follow-Up · Reply/All (Reply hidden on Quick Capture) */}
            <div className={css.whiteCard} data-testid="pipeline-step-5">
              <div className={css.cardHeaderRow}>
                <div className={css.cardTitleLeft}>
                  <label className={css.cardCheckLabel}>
                    <input
                      type="checkbox"
                      checked={Boolean(draft.includeFollowUp)}
                      data-testid="include-followup-checkbox"
                      onChange={(e) => setDraft((prev) => ({ ...prev, includeFollowUp: e.target.checked }))}
                    />
                    <span>{isCapture ? 'Disposition' : 'Follow-Up · Reply/All'}</span>
                  </label>
                  {!isCapture ? (
                    <div className={css.segmented} role="group" aria-label="Follow-up actions" data-testid="step-5b-followups">
                      {COMPACT_FOLLOW_UPS.map((f) => {
                        const active = draft.followUps.includes(f.key)
                        const blockedByPhi = isPatientClassified && (f.key === 'reply_all' || f.key === 'draft')
                        return (
                          <button
                            key={f.key}
                            type="button"
                            className={`${css.pill} ${css.pillSolidBlue}`}
                            aria-pressed={active}
                            disabled={Boolean(f.comingSoon) || blockedByPhi}
                            title={
                              f.comingSoon
                                ? `${f.label} (Coming soon)`
                                : blockedByPhi
                                  ? 'Disabled on Patient / Classified mail'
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
                  ) : null}
                </div>

                {!isCapture && !isPatientClassified && !masked ? (
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    disabled={redrafting}
                    data-testid="redraft-reply-btn"
                    onClick={() => void handleRedraft()}
                  >
                    {redrafting ? 'Drafting…' : 'Re-draft'}
                  </button>
                ) : null}
              </div>

              {!isCapture && replyAutoExpanded ? (
                <div className={css.replyBoxStack} data-testid="microform-reply">
                  <div className={css.replyAddressBar}>
                    <label className={css.replyAddrField}>
                      <span className={css.attMeta}>From:</span>
                      <select
                        className={css.inlineSelect}
                        aria-label="Reply From"
                        value={draft.replyFrom ?? ''}
                        onChange={(e) => setDraft((prev) => ({ ...prev, replyFrom: e.target.value }))}
                      >
                        {sendAsAddresses.length === 0 ? (
                          <option value="">Workspace verified send-as</option>
                        ) : (
                          sendAsAddresses.map((addr) => (
                            <option key={addr} value={addr}>{addr}</option>
                          ))
                        )}
                      </select>
                    </label>
                    <label className={css.replyAddrField}>
                      <span className={css.attMeta}>To:</span>
                      <input
                        type="text"
                        className={css.inlineInputBare}
                        aria-label="Reply To"
                        value={draft.replyTo ?? sender}
                        onChange={(e) => setDraft((prev) => ({ ...prev, replyTo: e.target.value }))}
                      />
                    </label>
                  </div>
                  <textarea
                    className={css.summaryTextarea}
                    rows={2}
                    aria-label="Reply draft"
                    placeholder="Draft reply (saved as approval-gated proposal)…"
                    value={draft.replyText}
                    onChange={(e) => setDraft((prev) => ({ ...prev, replyText: e.target.value }))}
                  />
                </div>
              ) : null}

              {/* Clean single-row Reply mode + Gmail Disposition bar */}
              <div className={css.cardFooterSplit}>
                {!isCapture && !isPatientClassified ? (
                  <div className={css.segmented} role="radiogroup" aria-label="Reply send mode">
                    {REPLY_SEND_MODES.map((m) => (
                      <button
                        key={m.key}
                        type="button"
                        role="radio"
                        aria-checked={(draft.replySendMode ?? 'save_draft') === m.key}
                        className={`${css.pill} ${css.pillSolidBlueRadio}`}
                        onClick={() => setDraft((prev) => ({ ...prev, replySendMode: m.key }))}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                ) : <span />}

                <div className={css.dispositionGroup}>
                  <span className={css.attMeta}>Gmail:</span>
                  <div className={css.segmented} role="radiogroup" aria-label="Gmail disposition" data-testid="step-5a-disposition">
                    {DISPOSITIONS.map((d) => {
                      const lockedByIgnore = isIgnoreMode && d.key !== 'bin'
                      return (
                        <button
                          key={d.key}
                          type="button"
                          role="radio"
                          disabled={lockedByIgnore}
                          title={lockedByIgnore ? 'Ignore mode locks Gmail disposition to Bin' : d.label}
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
                </div>
              </div>

              {showTrustedWarning ? (
                <div className={css.warningBox} role="note" data-testid="trusted-sender-warning">
                  Trusted sender guard: verify this message has no transactional anchor before moving to {draft.disposition === 'spam' ? 'Spam' : 'Bin'}.
                </div>
              ) : null}
            </div>

            {/* Card 4 · ☑ Categorisation (compact 1-line bar by default, expands on + Edit) */}
            {!isIgnoreMode ? (
              <div className={css.whiteCard} data-testid="pipeline-step-3">
                <div className={css.categorisationHeader}>
                  <label className={css.cardCheckLabel}>
                    <input
                      type="checkbox"
                      checked={draft.includeCategorisation !== false}
                      onChange={(e) => setDraft((prev) => ({ ...prev, includeCategorisation: e.target.checked }))}
                    />
                    <span>Categorisation</span>
                  </label>
                  {!categorisationExpanded ? (
                    <span className={css.compactSummaryInline} data-testid="categorisation-compact-summary">
                      {categorisationSummary}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className={css.linkActionBtn}
                    data-testid="categorisation-toggle"
                    aria-expanded={categorisationExpanded}
                    onClick={() => setCategorisationExpanded((v) => !v)}
                  >
                    {categorisationExpanded ? 'Done' : '+ Edit'}
                  </button>
                </div>

                {categorisationExpanded ? (
                  <div className={css.categorisationEditor} data-testid="categorisation-editor">
                    <div className={css.splitGrid}>
                      <div className={css.zone} data-testid="step-3-nambox">
                        <div className={css.zoneLabel}>Workspace</div>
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
                        <div className={css.zoneLabel}>Gmail labels</div>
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
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ',') {
                                e.preventDefault()
                                addCustomGmailLabel()
                              }
                            }}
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

                    <div className={css.splitGrid}>
                      <div className={css.zone} data-testid="categorisation-nb-labels">
                        <div className={css.zoneLabel}>NB labels</div>
                        <TagChipInput
                          values={draft.nbLabels ?? []}
                          onChange={(next) => setDraft((prev) => ({ ...prev, nbLabels: next }))}
                          suggestions={DEFAULT_NB_LABELS}
                          placeholder="Type NB label + Enter or ,"
                          ariaLabel="NB labels"
                        />
                      </div>
                      <div className={css.zone} data-testid="categorisation-nb-tags">
                        <div className={css.zoneLabel}>NB Tags</div>
                        <TagChipInput
                          values={draft.tags}
                          onChange={(next) => setDraft((prev) => ({ ...prev, tags: next }))}
                          suggestions={DEFAULT_TAG_SUGGESTIONS}
                          placeholder="Type NB tag + Enter or ,"
                          ariaLabel="NB Tags"
                        />
                      </div>
                    </div>

                    <div className={css.zone}>
                      <div className={css.inlineRow} style={{ justifyContent: 'space-between' }}>
                        <div className={css.inlineRow}>
                          <span className={css.zoneLabel}>Priority</span>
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
                      </div>
                      <textarea
                        className={css.summaryTextarea}
                        rows={2}
                        aria-label="Internal Remark"
                        placeholder="Private internal remark saved to this record…"
                        value={draft.internalRemark}
                        onChange={(e) => setDraft((prev) => ({ ...prev, internalRemark: e.target.value }))}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        {/* Partial-failure idempotent retry banner — bound strictly to this mailId */}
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

        {filingInvalid ? (
          <div className={css.retryBanner} role="alert" data-testid="filing-invalid-notice">
            <span>{draft.filingError || 'Fix the filing destination in Attachment before approving.'}</span>
          </div>
        ) : null}
      </div>

      {/* 4. Pinned Bottom White Footer (flex-shrink: 0 — NEVER overlaps middle content!) */}
      <div className={css.pinnedFooter} data-testid="proposal-sticky-footer">
        <div className={css.footerLearnBlock}>
          <div className={css.footerLearnLabel}>
            <label className={css.inlineRow} style={{ cursor: 'pointer', flex: '0 0 auto' }}>
              <input
                type="checkbox"
                checked={draft.learnRule}
                onChange={(e) => setDraft((prev) => ({ ...prev, learnRule: e.target.checked }))}
              />
              <strong>Learn</strong>
            </label>
            {draft.learnRule ? (
              <span className={css.hazelInlineText} data-testid="hazel-rule-preview">
                — {hazelPreview}
              </span>
            ) : null}
          </div>
          <span className={css.zeroAiNote}>Zero AI calls on approval</span>
        </div>

        <div className={css.footerBtnGroup}>
          {eligibleSimilar.length > 0 && onApplySimilar ? (
            <button
              type="button"
              className={css.secondaryBtn}
              data-testid="do-this-for-all-btn"
              onClick={() => void onApplySimilar(eligibleSimilar, draft)}
            >
              Do this for all {eligibleSimilar.length}
            </button>
          ) : null}

          <button
            type="button"
            className={css.approveBtn}
            disabled={filingInvalid}
            aria-label="Approve (Do it!)"
            data-testid="do-it-btn"
            onClick={() => {
              if (!filingInvalid) void onCommit(mail, draft)
            }}
          >
            Approve
          </button>

          <div className={css.splitBtnWrap}>
            <button
              type="button"
              className={css.approveNextBtn}
              disabled={filingInvalid}
              data-testid="approve-and-next-btn"
              onClick={() => {
                if (!filingInvalid) void onCommit(mail, draft, { advanceNext: true })
              }}
            >
              Approve &amp; Next <span className="nb-kbd-hint">⌘↵</span>
            </button>
            <button
              type="button"
              className={css.doItMenuBtn}
              aria-label="More commit actions"
              aria-expanded={menuOpen}
              data-testid="do-it-menu-btn"
              onClick={() => setMenuOpen((o) => !o)}
            >
              <Icon name="chev" size={12} />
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
                  Approve &amp; Next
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
