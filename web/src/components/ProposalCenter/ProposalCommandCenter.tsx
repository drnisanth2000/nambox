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
import {
  normalizeDisposition,
  normalizePriority,
  normalizeRetention,
  normalizeWinningEngine,
  type QuickReplyIntent,
} from '../../api/ai'
import type { FacetOption, FilingTarget, RecordView } from '../../api/contract'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { labelsOfMailRecord } from '../../api/mailV2'
import { addTaxonomyItem } from '../../api/settings'
import { detectUnsubscribePlan, type UnsubscribePlanInfo } from '../../api/wave3'
import {
  calendarEventIcsUrl,
  createCalendarEvent,
  deleteStagedAttachment,
  REPLY_ATTACHMENT_ACCEPT,
  REPLY_ATTACHMENT_MAX_COUNT,
  REPLY_ATTACHMENT_MAX_FILE_BYTES,
  REPLY_ATTACHMENT_MAX_TOTAL_BYTES,
  stageAttachmentFromMail,
  stageReplyAttachmentFile,
  type CalendarEventItem,
  type CreateCalendarEventInput,
  type StagedReplyAttachment,
} from '../../api/wave4'
import {
  extractEmbeddedStorySuggestion,
  extractSuggestedFilingFolder,
  linkMailToStory,
  suggestStoryForMail,
  type LinkMailToStoryInput,
  type StorySuggestion,
} from '../../api/wave5'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import { formatLocalDateInput, formatLocalTime, formatLocalTimeInput } from '../../ui/formatTime'
import { FilingPicker, type FilingProposalDraft } from '../FilingPicker'
import { TagChipInput } from '../TagChipInput/TagChipInput'
import { AttachmentsSubTab } from './AttachmentsSubTab'
import { FinanceBridgeCard } from './FinanceBridgeCard'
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
  type ProposedNewTaxonomy,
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
  nbLabelSuggestions?: readonly string[]
  tagSuggestions?: readonly string[]
  sendAsAddresses?: readonly string[]
  similarMails?: SimilarMailRef[]
  engineProposals?: readonly EngineProposalOption[]
  isPatientClassified?: boolean
  /** True when Settings → Local-Only AI for Patient mail is enabled. */
  patientLocalOnly?: boolean
  /** True when the record is held or un-decrypted PHI — masks metadata and suppresses attachments/FilingPicker. */
  masked?: boolean
  trustedSender?: boolean
  customCodebookTerms?: readonly CustomCodebookRule[]
  /** R3-16: Optional explicit rolling context layers shown in TransparencyAccordion badge. */
  rollingContextLayers?: readonly string[]
  onAddCustomCodebookTerm?: (term: string, token: string) => void | Promise<void>
  onDeleteCustomCodebookTerm?: (idOrToken: string) => void | Promise<void>
  onTogglePatient?: (classified: boolean) => void | Promise<void>
  onIgnoreAndBin: (mail: RecordView) => void | Promise<void>
  /** R3-12: 1-click Spam quick action with 5s Undo toast. */
  onQuickSpam?: (mail: RecordView) => void | Promise<void>
  /** R3-12: 1-click Mark Unread quick action with 5s Undo toast. */
  onQuickUnread?: (mail: RecordView) => void | Promise<void>
  /** R3-13: Approval-gated Unsubscribe action after 1-step tier confirmation popover. */
  onQuickUnsubscribe?: (mail: RecordView, plan: UnsubscribePlanInfo) => void | Promise<void>
  /** R3-12/R3-15: Direct Snooze action calling POST /api/v1/mail/:id/snooze with 5s Undo toast. */
  onQuickSnooze?: (mail: RecordView, snoozedUntilIso: string, snoozeNote?: string) => void | Promise<void>
  /** R3-17: Direct Calendar event save calling POST /api/v1/calendar/events with 1-click .ics confirmation. */
  onQuickCalendar?: (mail: RecordView, input: CreateCalendarEventInput) => Promise<CalendarEventItem | void> | void
  /** R3-18: Optional overrides for staging/deleting reply attachments (defaults to wave4 client helpers). */
  onStageReplyFile?: (file: File) => Promise<StagedReplyAttachment>
  onStageAttachmentFromMail?: (mailId: string, attachmentId: string) => Promise<StagedReplyAttachment>
  onDeleteStagedAttachment?: (id: string) => Promise<void>
  onCommit: (mail: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) => void | Promise<void>
  onApplySimilar?: (refs: SimilarMailRef[], draft: ProposalDraftState) => void | Promise<void>
  onSaveDraft?: (mail: RecordView, draft: ProposalDraftState) => void | Promise<void>
  onDeleteForever: (mail: RecordView) => void | Promise<void>
  /** Optional AI Instruction handler — strictly returns a revised draft only, never executes. */
  onReviseDraftWithAi?: (
    mail: RecordView,
    draft: ProposalDraftState,
    instruction: string,
    opts?: { edited_prompt?: string; force?: boolean; include_rolling_context?: boolean },
  ) => Promise<Partial<ProposalDraftState> & Record<string, unknown>>
  /** Optional Re-summarize handler — strictly returns summary text only, never executes. */
  onResummarize?: (mail: RecordView, draft: ProposalDraftState) => Promise<string>
  /** Optional Re-draft reply handler — strictly returns reply text (or structured object) only, never executes. */
  onRedraft?: (
    mail: RecordView,
    draft: ProposalDraftState,
    opts?: { intent?: QuickReplyIntent; instruction?: string },
  ) => Promise<string | { reply_text: string; decode_mismatch?: boolean; assistant_note?: string }>
  /** Optional override for adding a proposed taxonomy item (defaults to addTaxonomyItem API). */
  onAddTaxonomyItem?: (group: 'workspaces' | 'nb_labels' | 'tags', label: string) => Promise<unknown>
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
  /** R3-20 (D14): Optional pre-resolved Living Story suggestion or test overrides. */
  storySuggestion?: StorySuggestion | null
  onSuggestStory?: (mailId: string) => Promise<StorySuggestion | null>
  onLinkStory?: (storyId: string, input: LinkMailToStoryInput) => Promise<{ linked: boolean }>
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
  { engine: 'decision', label: 'Decision' },
  { engine: 'ml', label: 'ML' },
  { engine: 'rules', label: 'Plain Code' },
]

const QUICK_REPLY_INTENTS: ReadonlyArray<{ key: QuickReplyIntent; label: string; fallbackText: (title: string) => string }> = [
  { key: 'thanks', label: 'Thanks', fallbackText: () => 'Thank you for sending this over — received and noted.' },
  { key: 'confirm', label: 'Confirm', fallbackText: (t) => `Confirmed — thank you for the update regarding "${t}".` },
  { key: 'decline_politely', label: 'Decline politely', fallbackText: () => 'Thank you for reaching out. I will have to pass on this for now, and appreciate you thinking of me.' },
  { key: 'ask_details', label: 'Ask details', fallbackText: (t) => `Thank you for your message regarding "${t}". Could you please share a few more details so I can review?` },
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

function detectWinningEngine(
  mail: RecordView,
  engines: readonly EngineProposalOption[],
): ProposalEngineKey | null {
  const fromOption = normalizeWinningEngine(engines.find((e) => e.winning_engine)?.winning_engine)
  const fromField = normalizeWinningEngine(mail.current.fields.winning_engine)
  const aiField = mail.current.fields.ai_suggestion as { winning_engine?: unknown } | undefined
  const fromAiField = normalizeWinningEngine(aiField?.winning_engine)
  const candidate = fromOption ?? fromField ?? fromAiField
  if (candidate) {
    const match = engines.find((e) => e.engine === candidate && e.status === 'ready')
    if (match) return match.engine
  }
  return engines.find((e) => e.status === 'ready')?.engine ?? null
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

function hasUnknownBracketToken(text: string): boolean {
  return /\[NB_[A-Z0-9_]+\]/.test(text)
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
  const suggestedFilingFolder = masked ? null : extractSuggestedFilingFolder(mail.current.fields)

  return {
    retention: 'summary_points',
    includeFileInNb: true,
    editableSummary: deriveInitialSummary(mail, masked),
    attachmentActions,
    attachmentRenames: {},
    includeAttachment: attachments.length > 0,
    filingTarget: hasInitialPasswordPdf ? 'mac' : 'both',
    filingFolder: suggestedFilingFolder ?? `${existingWorkspaces[0] || 'Personal'}/${fy}/Invoices & Receipts`,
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
    snoozeTime: '',
    snoozeNote: '',
    calendarSummary: '',
    calendarDate: '',
    calendarTime: '',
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
  gmailLabelsAvailable = [],
  nbLabelSuggestions = [],
  tagSuggestions = [],
  sendAsAddresses = [],
  similarMails = [],
  engineProposals,
  isPatientClassified = false,
  patientLocalOnly = false,
  masked = false,
  trustedSender = false,
  customCodebookTerms,
  rollingContextLayers,
  onAddCustomCodebookTerm,
  onDeleteCustomCodebookTerm,
  onTogglePatient,
  onIgnoreAndBin,
  onQuickSpam,
  onQuickUnread,
  onQuickUnsubscribe,
  onQuickSnooze,
  onQuickCalendar,
  onStageReplyFile,
  onStageAttachmentFromMail,
  onDeleteStagedAttachment,
  onCommit,
  onApplySimilar,
  onSaveDraft,
  onDeleteForever,
  onReviseDraftWithAi,
  onResummarize,
  onRedraft,
  onAddTaxonomyItem,
  failedStep = null,
  onRetryFailedStep,
  commitTrigger = 0,
  panelTitle,
  panelSender,
  panelTimeIso,
  onCollapsePanel,
  hideCollapseButton = false,
  topBodySlot,
  storySuggestion: storySuggestionProp,
  onSuggestStory,
  onLinkStory,
}: ProposalCommandCenterProps) {
  const isCapture = mail.kind === 'note' && mail.current.fields.record_kind === 'capture'
  const isPhiMailForStory = Boolean(
    isPatientClassified
    || masked
    || (typeof mail.current.fields.sensitivity === 'string'
      && (mail.current.fields.sensitivity.trim().toLowerCase() === 'phi'
        || mail.current.fields.sensitivity.trim().toLowerCase() === 'vault'))
    || (typeof mail.current.fields.held === 'string' && mail.current.fields.held.trim()),
  )
  const embeddedStorySuggestion = useMemo(
    () => (isPhiMailForStory ? null : extractEmbeddedStorySuggestion(mail.current.fields)),
    [isPhiMailForStory, mail.current.fields],
  )
  const embeddedStoryId = embeddedStorySuggestion?.story_id ?? ''
  const propStoryKey = storySuggestionProp === undefined
    ? '__undef__'
    : storySuggestionProp === null
      ? '__null__'
      : storySuggestionProp.story_id
  const activeMailIdRef = useRef(mail.id)
  activeMailIdRef.current = mail.id
  const [fetchedStorySuggestion, setFetchedStorySuggestion] = useState<StorySuggestion | null>(null)
  const [storyBannerDismissed, setStoryBannerDismissed] = useState(false)
  const [storyLinking, setStoryLinking] = useState(false)
  const [storyLinkedTitle, setStoryLinkedTitle] = useState<string | null>(null)
  const [storyLinkError, setStoryLinkError] = useState<string | null>(null)

  useEffect(() => {
    setStoryBannerDismissed(false)
    setStoryLinking(false)
    setStoryLinkedTitle(null)
    setStoryLinkError(null)
    setFetchedStorySuggestion(null)
    if (isPhiMailForStory || isCapture) return
    if (propStoryKey !== '__undef__' || embeddedStoryId) return
    let cancelled = false
    const loader = onSuggestStory
      ? () => onSuggestStory(mail.id)
      : () => suggestStoryForMail(mail.id, { silent401: true })
    void loader()
      .then((suggestion) => {
        if (!cancelled) setFetchedStorySuggestion(suggestion)
      })
      .catch(() => {
        if (!cancelled) setFetchedStorySuggestion(null)
      })
    return () => {
      cancelled = true
    }
  }, [embeddedStoryId, isCapture, isPhiMailForStory, mail.id, onSuggestStory, propStoryKey])

  const activeStorySuggestion: StorySuggestion | null = isPhiMailForStory || isCapture
    ? null
    : (storySuggestionProp !== undefined ? storySuggestionProp : (embeddedStorySuggestion ?? fetchedStorySuggestion))

  const attachments = useMemo(() => (masked ? [] : extractAttachments(mail)), [mail, masked])
  const resolvedEngines = useMemo(() => resolveEngineProposals(engineProposals), [engineProposals])
  const aiBlockedByPolicy = masked || (isPatientClassified && patientLocalOnly)
  const [draft, setDraft] = useState<ProposalDraftState>(
    () => initialDraftFor(mail, isPatientClassified, masked, sendAsAddresses),
  )
  const [selectedEngine, setSelectedEngine] = useState<ProposalEngineKey | null>(() =>
    detectWinningEngine(mail, resolveEngineProposals(engineProposals)),
  )
  const [activeSubTab, setActiveSubTab] = useState<'proposal' | 'attachments'>('proposal')
  const [engineNotice, setEngineNotice] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [primePopover, setPrimePopover] = useState<'snooze' | 'calendar' | 'unsubscribe' | null>(null)
  const [primeNotice, setPrimeNotice] = useState<string | null>(null)
  const [savingCalendar, setSavingCalendar] = useState(false)
  const [savedCalendarToast, setSavedCalendarToast] = useState<{ id: string; title: string; startAt: string } | null>(null)
  const [includeRollingContext, setIncludeRollingContext] = useState(true)
  const [stagedReplyAttachments, setStagedReplyAttachments] = useState<StagedReplyAttachment[]>([])
  const [stagingReplyAtt, setStagingReplyAtt] = useState(false)
  const [replyAttachError, setReplyAttachError] = useState<string | null>(null)
  const replyFileInputRef = useRef<HTMLInputElement | null>(null)
  const stagingGenRef = useRef(0)
  const stagedReplyAttachmentsRef = useRef<StagedReplyAttachment[]>([])
  stagedReplyAttachmentsRef.current = stagedReplyAttachments
  const committedAttachmentIdsRef = useRef<Set<string>>(new Set())
  const onDeleteStagedAttachmentRef = useRef(onDeleteStagedAttachment)
  onDeleteStagedAttachmentRef.current = onDeleteStagedAttachment
  const unsubscribePlan = useMemo(() => detectUnsubscribePlan(mail), [mail])

  const handleLinkToExistingStory = useCallback(async () => {
    if (!activeStorySuggestion || storyLinking || storyLinkedTitle) return
    const targetMailId = mail.id
    const targetStory = activeStorySuggestion
    setStoryLinking(true)
    setStoryLinkError(null)
    try {
      const payload: LinkMailToStoryInput = {
        mail_id: targetMailId,
        ...(draft.filingFolder.trim() ? { filing_folder: draft.filingFolder.trim() } : {}),
      }
      if (onLinkStory) {
        await onLinkStory(targetStory.story_id, payload)
      } else {
        await linkMailToStory(targetStory.story_id, payload)
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('nambox:stories-updated', {
            detail: { storyId: targetStory.story_id, mailId: targetMailId },
          }),
        )
      }
      if (activeMailIdRef.current !== targetMailId) return
      setStoryLinkedTitle(targetStory.title)
    } catch (err) {
      if (activeMailIdRef.current !== targetMailId) return
      setStoryLinkError(err instanceof Error ? err.message : 'Could not link mail to story.')
    } finally {
      if (activeMailIdRef.current === targetMailId) {
        setStoryLinking(false)
      }
    }
  }, [activeStorySuggestion, draft.filingFolder, mail.id, onLinkStory, storyLinkedTitle, storyLinking])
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
  const [quickReplyPrompt, setQuickReplyPrompt] = useState('')
  const [decodeMismatch, setDecodeMismatch] = useState(false)
  const [unsubscribeRecommended, setUnsubscribeRecommended] = useState(false)
  const [extraProposedTaxonomy, setExtraProposedTaxonomy] = useState<ProposedNewTaxonomy | null>(null)
  const [appliedProposedKeys, setAppliedProposedKeys] = useState<Set<string>>(() => new Set())
  const [creatingTaxonomyKey, setCreatingTaxonomyKey] = useState<string | null>(null)
  const [aiPlanSentenceOverride, setAiPlanSentenceOverride] = useState<string | null>(null)
  const aiInstructionRef = useRef<HTMLInputElement | null>(null)
  const prevMaskedRef = useRef(masked)

  // R3-08: Track manually edited fields per mail.id so structured AI hydration NEVER overwrites owner edits.
  const dirtyFieldsRef = useRef<Set<string>>(new Set())
  const userSelectedEngineRef = useRef(false)
  const lastHydratedSigRef = useRef<string>('')
  const preIgnoreDispositionRef = useRef<GmailDisposition>('archive')
  const lastEngineTagsRef = useRef<string[]>([])
  const lastHandledTrigger = useRef(commitTrigger)

  function markDirty(field: string) {
    dirtyFieldsRef.current.add(field)
  }

  const applyStructuredPatchToDraft = useCallback(
    (
      prev: ProposalDraftState,
      rawPatch: Record<string, unknown>,
      opts: { respectDirty: boolean },
    ): ProposalDraftState => {
      const canSet = (field: string) => !opts.respectDirty || !dirtyFieldsRef.current.has(field)
      const next: ProposalDraftState = { ...prev }

      const summaryVal = typeof rawPatch.summary === 'string'
        ? rawPatch.summary
        : typeof rawPatch.editableSummary === 'string'
          ? rawPatch.editableSummary
          : undefined
      if (summaryVal !== undefined && summaryVal.trim() && canSet('editableSummary')) {
        next.editableSummary = summaryVal
      }

      const normRet = normalizeRetention(rawPatch.retention)
      if (normRet && canSet('retention')) {
        next.retention = normRet
      }

      const normDisp = normalizeDisposition(rawPatch.disposition)
      if (normDisp.disposition && canSet('disposition')) {
        if (next.retention === 'ignore') {
          preIgnoreDispositionRef.current = normDisp.disposition
          next.disposition = 'bin'
        } else {
          next.disposition = normDisp.disposition
        }
      }

      const normPriority = normalizePriority(rawPatch.priority)
      if (normPriority && canSet('priority')) {
        next.priority = normPriority
      }

      if (isStringArray(rawPatch.workspaces) && rawPatch.workspaces.length > 0 && canSet('workspaces')) {
        next.workspaces = [...rawPatch.workspaces]
      }

      const emailLabelsVal = isStringArray(rawPatch.email_labels)
        ? rawPatch.email_labels
        : isStringArray(rawPatch.gmailLabels)
          ? rawPatch.gmailLabels
          : undefined
      if (emailLabelsVal && emailLabelsVal.length > 0 && canSet('gmailLabels')) {
        next.gmailLabels = Array.from(new Set(emailLabelsVal))
      }

      const nbLabelsVal = isStringArray(rawPatch.nb_labels)
        ? rawPatch.nb_labels
        : isStringArray(rawPatch.nbLabels)
          ? rawPatch.nbLabels
          : undefined
      if (nbLabelsVal && nbLabelsVal.length > 0 && canSet('nbLabels')) {
        next.nbLabels = Array.from(new Set(nbLabelsVal))
      }

      if (isStringArray(rawPatch.tags) && rawPatch.tags.length > 0 && canSet('tags')) {
        const prevEngineTags = lastEngineTagsRef.current
        const manualTags = prev.tags.filter((t) => !prevEngineTags.includes(t))
        const addedByEngine = rawPatch.tags.filter((t) => !manualTags.includes(t))
        lastEngineTagsRef.current = addedByEngine
        next.tags = Array.from(new Set([...manualTags, ...addedByEngine]))
      }

      if (!isPatientClassified && !isCapture) {
        const replyVal = typeof rawPatch.reply_draft === 'string'
          ? rawPatch.reply_draft
          : typeof rawPatch.replyText === 'string'
            ? rawPatch.replyText
            : undefined
        const needsReply = rawPatch.needs_reply === true
        if (replyVal !== undefined && replyVal.trim() && canSet('replyText')) {
          next.replyText = replyVal
          next.includeFollowUp = true
          if (!next.followUps.includes('reply_all') && !next.followUps.includes('draft')) {
            next.followUps = [...next.followUps, 'reply_all']
          }
        } else if (needsReply && canSet('replyText')) {
          next.includeFollowUp = true
          if (!next.followUps.includes('reply_all') && !next.followUps.includes('draft')) {
            next.followUps = [...next.followUps, 'reply_all']
          }
        }

        const rawSendMode = rawPatch.reply_send_mode ?? rawPatch.replySendMode
        if (
          (rawSendMode === 'save_draft' || rawSendMode === 'send' || rawSendMode === 'leave_it')
          && canSet('replySendMode')
        ) {
          next.replySendMode = rawSendMode
        }
        // Major #8: Never allow replySendMode === 'send' when decode_mismatch is flagged.
        if (rawPatch.decode_mismatch === true && next.replySendMode === 'send') {
          next.replySendMode = 'save_draft'
        }
      }

      return next
    },
    [isCapture, isPatientClassified],
  )

  const cleanupAbandonedStagedAttachments = useCallback(() => {
    const abandoned = stagedReplyAttachmentsRef.current.filter(
      (att) => att.id && !committedAttachmentIdsRef.current.has(att.id),
    )
    stagedReplyAttachmentsRef.current = []
    committedAttachmentIdsRef.current.clear()
    if (abandoned.length === 0) return
    const deleteFn = onDeleteStagedAttachmentRef.current ?? deleteStagedAttachment
    for (const att of abandoned) {
      void Promise.resolve(deleteFn(att.id)).catch(() => {
        // Best-effort server cleanup of abandoned staged draft attachments.
      })
    }
  }, [])

  useEffect(() => {
    stagingGenRef.current += 1
    cleanupAbandonedStagedAttachments()
    const nextDraft = initialDraftFor(mail, isPatientClassified, masked, sendAsAddresses)
    dirtyFieldsRef.current = new Set()
    userSelectedEngineRef.current = false
    lastHydratedSigRef.current = ''
    setDraft(nextDraft)
    preIgnoreDispositionRef.current = nextDraft.disposition
    lastEngineTagsRef.current = []
    prevMaskedRef.current = masked
    setSelectedEngine(detectWinningEngine(mail, resolveEngineProposals(engineProposals)))
    setActiveSubTab('proposal')
    setEngineNotice(null)
    setMenuOpen(false)
    setDeleteModalOpen(false)
    setPrimePopover(null)
    setPrimeNotice(null)
    setSavingCalendar(false)
    setSavedCalendarToast(null)
    setIncludeRollingContext(true)
    setStagedReplyAttachments([])
    setStagingReplyAtt(false)
    setReplyAttachError(null)
    setEditPathOpen(false)
    setCategorisationExpanded(false)
    setReviseOpen(false)
    setLocalPdfPassword('')
    setShowPdfPassword(false)
    setAiDraftStatus(null)
    setRevisingAi(false)
    setResummarizing(false)
    setRedrafting(false)
    setQuickReplyPrompt('')
    setDecodeMismatch(false)
    setUnsubscribeRecommended(false)
    setExtraProposedTaxonomy(null)
    setAppliedProposedKeys(new Set())
    setCreatingTaxonomyKey(null)
    setAiPlanSentenceOverride(null)
  }, [mail.id, cleanupAbandonedStagedAttachments])

  // CR #5067388395: Keep draft.replyFrom in sync when sendAsAddresses finishes loading asynchronously.
  useEffect(() => {
    if (!sendAsAddresses || sendAsAddresses.length === 0) return
    setDraft((prev) => {
      if (prev.replyFrom && sendAsAddresses.includes(prev.replyFrom)) return prev
      return { ...prev, replyFrom: sendAsAddresses[0] ?? prev.replyFrom }
    })
  }, [sendAsAddresses])

  // When fresh live engine proposals arrive (e.g. after "Run AI proposals") or winning_engine changes
  // for the same mail, auto-select the winning engine tab AND hydrate its fields (respecting dirtyFieldsRef)
  // unless the user manually switched tabs.
  useEffect(() => {
    if (userSelectedEngineRef.current) return
    const winner = detectWinningEngine(mail, resolvedEngines)
    if (winner && winner !== selectedEngine) {
      setSelectedEngine(winner)
      const winnerOpt = resolvedEngines.find((e) => e.engine === winner && e.status === 'ready')
      if (winnerOpt && !masked) {
        const normDisp = normalizeDisposition(winnerOpt.disposition)
        if (winnerOpt.decode_mismatch === true) {
          setDecodeMismatch(true)
        }
        if (winnerOpt.unsubscribe_recommended === true || normDisp.unsubscribeRecommended) {
          setUnsubscribeRecommended(true)
        }
        if (winnerOpt.plan_sentence) {
          setAiPlanSentenceOverride(winnerOpt.plan_sentence)
        }
        setDraft((prev) =>
          applyStructuredPatchToDraft(
            prev,
            {
              ...winnerOpt,
              workspaces: winnerOpt.workspaces,
              tags: winnerOpt.tags,
              disposition: winnerOpt.disposition ?? undefined,
            } as unknown as Record<string, unknown>,
            { respectDirty: true },
          ),
        )
      }
    }
  }, [mail, masked, resolvedEngines, selectedEngine, applyStructuredPatchToDraft])

  // R3-08: Hydrate structured AI proposal fields into Card 1/3/4 while strictly respecting dirtyFieldsRef.
  useEffect(() => {
    if (masked) return
    const targetEngine = resolvedEngines.find((e) => e.engine === selectedEngine && e.status === 'ready')
      ?? resolvedEngines.find((e) => e.status === 'ready')
    if (!targetEngine) return
    const normDisp = normalizeDisposition(targetEngine.disposition)
    const hasStructured = Boolean(
      targetEngine.summary
      || targetEngine.retention
      || targetEngine.priority
      || (targetEngine.email_labels && targetEngine.email_labels.length > 0)
      || (targetEngine.nb_labels && targetEngine.nb_labels.length > 0)
      || targetEngine.needs_reply
      || targetEngine.reply_draft
      || targetEngine.reply_send_mode
      || targetEngine.proposed_new_taxonomy
      || targetEngine.decode_mismatch
      || targetEngine.unsubscribe_recommended
      || normDisp.unsubscribeRecommended
      || targetEngine.plan_sentence,
    )
    if (!hasStructured) return
    const sig = JSON.stringify({
      id: mail.id,
      engine: targetEngine.engine,
      summary: targetEngine.summary,
      retention: targetEngine.retention,
      disposition: targetEngine.disposition,
      priority: targetEngine.priority,
      workspaces: targetEngine.workspaces,
      email_labels: targetEngine.email_labels,
      nb_labels: targetEngine.nb_labels,
      tags: targetEngine.tags,
      needs_reply: targetEngine.needs_reply,
      reply_draft: targetEngine.reply_draft,
      reply_send_mode: targetEngine.reply_send_mode,
      decode_mismatch: targetEngine.decode_mismatch,
      unsubscribe_recommended: targetEngine.unsubscribe_recommended,
      plan_sentence: targetEngine.plan_sentence,
    })
    if (lastHydratedSigRef.current === sig) return
    lastHydratedSigRef.current = sig
    if (targetEngine.decode_mismatch === true) {
      setDecodeMismatch(true)
    }
    if (targetEngine.unsubscribe_recommended === true || normDisp.unsubscribeRecommended) {
      setUnsubscribeRecommended(true)
    }
    if (targetEngine.plan_sentence) {
      setAiPlanSentenceOverride(targetEngine.plan_sentence)
    }
    setDraft((prev) =>
      applyStructuredPatchToDraft(
        prev,
        targetEngine as unknown as Record<string, unknown>,
        { respectDirty: true },
      ),
    )
  }, [mail.id, masked, resolvedEngines, selectedEngine, applyStructuredPatchToDraft])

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

  // V2-25 & R3-18: Deterministically wipe in-memory PDF password, custom Codebook terms, and staged reply attachments on logout/401/cf-reauth/unmount.
  useEffect(() => {
    const wipeSensitive = () => {
      stagingGenRef.current += 1
      stagedReplyAttachmentsRef.current = []
      committedAttachmentIdsRef.current.clear()
      setLocalPdfPassword('')
      setShowPdfPassword(false)
      setLocalCodebookTerms([])
      setStagedReplyAttachments([])
      setStagingReplyAtt(false)
      setReplyAttachError(null)
      setDraft((prev) => (prev.replyAttachments?.length ? { ...prev, replyAttachments: [] } : prev))
    }
    window.addEventListener('nambox:logout', wipeSensitive)
    window.addEventListener('nambox:unauthorized', wipeSensitive)
    window.addEventListener(CF_REAUTH_EVENT, wipeSensitive)
    return () => {
      stagingGenRef.current += 1
      cleanupAbandonedStagedAttachments()
      wipeSensitive()
      window.removeEventListener('nambox:logout', wipeSensitive)
      window.removeEventListener('nambox:unauthorized', wipeSensitive)
      window.removeEventListener(CF_REAUTH_EVENT, wipeSensitive)
    }
  }, [cleanupAbandonedStagedAttachments])

  const effectiveCodebookTerms = useMemo(
    () => [...(customCodebookTerms ?? []), ...localCodebookTerms],
    [customCodebookTerms, localCodebookTerms],
  )

  function applyEngineProposal(opt: EngineProposalOption) {
    if (opt.status !== 'ready') return
    userSelectedEngineRef.current = true
    setSelectedEngine(opt.engine)
    const normDisp = normalizeDisposition(opt.disposition)
    if (opt.decode_mismatch === true) {
      setDecodeMismatch(true)
    }
    if (opt.unsubscribe_recommended === true || normDisp.unsubscribeRecommended) {
      setUnsubscribeRecommended(true)
    }
    if (opt.plan_sentence) {
      setAiPlanSentenceOverride(opt.plan_sentence)
    }
    setDraft((prev) =>
      applyStructuredPatchToDraft(
        prev,
        {
          ...opt,
          workspaces: opt.workspaces,
          tags: opt.tags,
          disposition: opt.disposition ?? undefined,
        } as unknown as Record<string, unknown>,
        { respectDirty: false },
      ),
    )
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
  const commitBlockedByDecodeMismatch = decodeMismatch && draft.replySendMode === 'send'
  const commitBlocked = filingInvalid || commitBlockedByDecodeMismatch || stagingReplyAtt

  function markCommittedReplyAttachmentsIfUsed() {
    const submitsReplyWithAttachments = !isCapture
      && !isPatientClassified
      && draft.includeFollowUp !== false
      && draft.replySendMode !== 'leave_it'
      && (draft.followUps.includes('reply_all') || draft.followUps.includes('draft'))
      && draft.replyText.trim().length > 0
    if (!submitsReplyWithAttachments) return
    for (const att of stagedReplyAttachments) {
      if (att.id) committedAttachmentIdsRef.current.add(att.id)
    }
  }

  function handleCommitClick(opts?: { advanceNext?: boolean }) {
    if (commitBlockedByDecodeMismatch) {
      setAiDraftStatus('Cannot send reply while an unresolved Codebook placeholder token is present. Edit the reply or switch to Save Draft.')
      return
    }
    if (filingInvalid || stagingReplyAtt) return
    markCommittedReplyAttachmentsIfUsed()
    const nextDraft: ProposalDraftState = stagedReplyAttachments.length > 0
      ? { ...draft, replyAttachments: stagedReplyAttachments }
      : draft
    void onCommit(mail, nextDraft, opts)
  }

  useEffect(() => {
    if (commitTrigger > lastHandledTrigger.current) {
      lastHandledTrigger.current = commitTrigger
      if (!commitBlocked) {
        markCommittedReplyAttachmentsIfUsed()
        const nextDraft: ProposalDraftState = stagedReplyAttachments.length > 0
          ? { ...draft, replyAttachments: stagedReplyAttachments }
          : draft
        void onCommit(mail, nextDraft)
      }
    }
  }, [commitTrigger, commitBlocked])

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
    () => aiPlanSentenceOverride || activeEngineOption?.plan_sentence || buildSuggestedPlanSentence(draft, attachments.length, tagOptions, isCapture),
    [aiPlanSentenceOverride, activeEngineOption?.plan_sentence, draft, attachments.length, tagOptions, isCapture],
  )
  const engineRationaleNote = useMemo(() => {
    const raw = activeEngineOption?.status === 'ready' ? (activeEngineOption.assistant_note || activeEngineOption.rationale)?.trim() : ''
    if (!raw || raw === suggestedPlanSentence) return null
    return raw
  }, [activeEngineOption, suggestedPlanSentence])

  const redactedPromptText = activeEngineOption?.redactedPrompt
    || (aiBlockedByPolicy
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

  const proposedTaxonomyChips = useMemo(() => {
    const tags = new Set<string>()
    const nbLabels = new Set<string>()
    const sources = [activeEngineOption?.proposed_new_taxonomy, extraProposedTaxonomy]
    for (const src of sources) {
      if (!src) continue
      for (const t of src.tags ?? []) {
        const trimmed = t.trim()
        if (trimmed && !draft.tags.some((x) => x.toLowerCase() === trimmed.toLowerCase()) && !appliedProposedKeys.has(`tags:${trimmed.toLowerCase()}`)) {
          tags.add(trimmed)
        }
      }
      for (const l of src.nb_labels ?? []) {
        const trimmed = l.trim()
        if (trimmed && !(draft.nbLabels ?? []).some((x) => x.toLowerCase() === trimmed.toLowerCase()) && !appliedProposedKeys.has(`nb_labels:${trimmed.toLowerCase()}`)) {
          nbLabels.add(trimmed)
        }
      }
    }
    return [
      ...Array.from(tags).map((label) => ({ group: 'tags' as const, label })),
      ...Array.from(nbLabels).map((label) => ({ group: 'nb_labels' as const, label })),
    ]
  }, [activeEngineOption?.proposed_new_taxonomy, extraProposedTaxonomy, draft.tags, draft.nbLabels, appliedProposedKeys])

  function handleSelectRetention(nextRetention: RetentionMode) {
    markDirty('retention')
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
    markDirty('workspaces')
    setDraft((prev) => ({
      ...prev,
      workspaces: prev.workspaces.includes(key)
        ? prev.workspaces.filter((w) => w !== key)
        : [...prev.workspaces, key],
    }))
  }

  function toggleGmailLabel(label: string) {
    markDirty('gmailLabels')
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
    markDirty('gmailLabels')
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

  async function handleAiInstruction(
    overrideInstruction?: string,
    opts?: { edited_prompt?: string; force?: boolean; rethrow?: boolean },
  ) {
    const instruction = (overrideInstruction ?? draft.aiInstruction).trim()
    if (!instruction || revisingAi || aiBlockedByPolicy) return
    const targetMailId = mail.id
    setRevisingAi(true)
    setAiDraftStatus(null)
    try {
      let patch: Record<string, unknown>
      if (onReviseDraftWithAi) {
        const reviseOpts: { edited_prompt?: string; force?: boolean; include_rolling_context?: boolean } = {
          ...(opts?.edited_prompt ? { edited_prompt: opts.edited_prompt } : {}),
          ...(opts?.force ? { force: true } : {}),
          ...(!isPatientClassified && !includeRollingContext ? { include_rolling_context: false } : {}),
        }
        patch = await onReviseDraftWithAi(
          mail,
          draft,
          instruction,
          Object.keys(reviseOpts).length > 0 ? reviseOpts : undefined,
        )
        if (activeMailIdRef.current !== targetMailId) return
      } else {
        patch = parseLocalDraftInstruction(instruction) as Record<string, unknown>
        if (activeMailIdRef.current !== targetMailId) return
      }
      if (Object.keys(patch).length === 0) {
        setAiDraftStatus('No draft changes matched that instruction (nothing executed).')
        return
      }
      if (patch.decode_mismatch === true) {
        setDecodeMismatch(true)
      } else if (
        typeof patch.reply_draft === 'string'
        && patch.reply_draft.trim()
        && !hasUnknownBracketToken(patch.reply_draft)
      ) {
        setDecodeMismatch(false)
      }
      if (normalizeDisposition(patch.disposition).unsubscribeRecommended) {
        setUnsubscribeRecommended(true)
      }
      if (typeof patch.plan_sentence === 'string' && patch.plan_sentence.trim()) {
        setAiPlanSentenceOverride(patch.plan_sentence.trim())
      }
      if (patch.proposed_new_taxonomy && typeof patch.proposed_new_taxonomy === 'object') {
        setExtraProposedTaxonomy(patch.proposed_new_taxonomy as ProposedNewTaxonomy)
      }
      setDraft((prev) => applyStructuredPatchToDraft(prev, patch, { respectDirty: false }))
      const note = typeof patch.assistant_note === 'string' && patch.assistant_note.trim()
        ? patch.assistant_note.trim()
        : 'Draft updated — review and click Approve to commit (nothing executed).'
      setAiDraftStatus(note)
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setAiDraftStatus(err instanceof Error ? err.message : 'Could not revise draft right now.')
      }
      if (opts?.rethrow) throw err
    } finally {
      if (activeMailIdRef.current === targetMailId) {
        setRevisingAi(false)
      }
    }
  }

  async function handleRerunWithEditedPrompt(editedPrompt: string) {
    await handleAiInstruction('Re-run proposal with edited prompt', {
      edited_prompt: editedPrompt,
      force: true,
      rethrow: true,
    })
  }

  async function handleResummarize() {
    if (resummarizing || aiBlockedByPolicy) return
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

  async function handleRedraft(opts?: { intent?: QuickReplyIntent; instruction?: string }) {
    if (redrafting || isPatientClassified || masked) return
    const targetMailId = mail.id
    setRedrafting(true)
    try {
      if (onRedraft) {
        const result = await onRedraft(mail, draft, opts)
        if (activeMailIdRef.current !== targetMailId) return
        const nextReply = typeof result === 'string' ? result : result.reply_text
        const hasMismatch =
          (typeof result === 'object' && result !== null && result.decode_mismatch === true)
          || hasUnknownBracketToken(nextReply)
        setDecodeMismatch(hasMismatch)
        setDraft((prev) => ({
          ...prev,
          replyText: nextReply,
          includeFollowUp: true,
          replySendMode: hasMismatch && prev.replySendMode === 'send' ? 'save_draft' : prev.replySendMode,
          followUps: prev.followUps.includes('reply_all') || prev.followUps.includes('draft')
            ? prev.followUps
            : [...prev.followUps, 'reply_all'],
        }))
        if (opts?.instruction) setQuickReplyPrompt('')
      } else {
        const intentSpec = opts?.intent ? QUICK_REPLY_INTENTS.find((q) => q.key === opts.intent) : undefined
        const fallbackText = intentSpec
          ? intentSpec.fallbackText(title)
          : opts?.instruction?.trim()
            ? `Regarding "${title}": ${opts.instruction.trim()}`
            : `Thank you for your message regarding "${title}". I have received it and will follow up shortly.`
        if (!hasUnknownBracketToken(fallbackText)) {
          setDecodeMismatch(false)
        }
        setDraft((prev) => ({
          ...prev,
          replyText: opts?.intent || opts?.instruction ? fallbackText : (prev.replyText.trim() || fallbackText),
          includeFollowUp: true,
          followUps: prev.followUps.includes('reply_all') || prev.followUps.includes('draft')
            ? prev.followUps
            : [...prev.followUps, 'reply_all'],
        }))
        if (opts?.instruction) setQuickReplyPrompt('')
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

  async function handleDeleteCodebookTerm(idOrToken: string) {
    if (onDeleteCustomCodebookTerm) {
      await onDeleteCustomCodebookTerm(idOrToken)
    }
    setLocalCodebookTerms((prev) => prev.filter((r) => r.id !== idOrToken && r.token !== idOrToken))
  }

  async function handleApplyProposedTaxonomy(group: 'tags' | 'nb_labels', label: string) {
    const key = `${group}:${label.toLowerCase()}`
    if (creatingTaxonomyKey) return
    const targetMailId = mail.id
    setCreatingTaxonomyKey(key)
    try {
      const addFn = onAddTaxonomyItem ?? addTaxonomyItem
      await addFn(group, label)
      if (activeMailIdRef.current !== targetMailId) return
      if (group === 'tags') {
        markDirty('tags')
        setDraft((prev) => ({
          ...prev,
          tags: prev.tags.some((t) => t.toLowerCase() === label.toLowerCase()) ? prev.tags : [...prev.tags, label],
        }))
      } else {
        markDirty('nbLabels')
        setDraft((prev) => ({
          ...prev,
          nbLabels: (prev.nbLabels ?? []).some((l) => l.toLowerCase() === label.toLowerCase())
            ? prev.nbLabels
            : [...(prev.nbLabels ?? []), label],
        }))
      }
      setAppliedProposedKeys((prev) => new Set(prev).add(key))
      setAiDraftStatus(`Created and applied ${group === 'tags' ? 'tag' : 'NB label'} "${label}".`)
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setAiDraftStatus(err instanceof Error ? err.message : `Could not create "${label}".`)
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) setCreatingTaxonomyKey(null)
    }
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
        initialWorkspace={draft.workspaces[0] || tagOptions[0]?.key || ''}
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

  const resolvedRollingContextLayers = useMemo<readonly string[] | undefined>(() => {
    if (rollingContextLayers !== undefined) return rollingContextLayers
    if (activeEngineOption && Array.isArray(activeEngineOption.context_layers_used)) {
      return activeEngineOption.context_layers_used
    }
    if (activeEngineOption && Array.isArray(activeEngineOption.rolling_context_layers)) {
      return activeEngineOption.rolling_context_layers
    }
    const aiField = mail.current.fields.ai_suggestion as {
      context_layers_used?: unknown
      rolling_context_layers?: unknown
    } | undefined
    const rawLayers = Array.isArray(aiField?.context_layers_used)
      ? aiField.context_layers_used
      : Array.isArray(aiField?.rolling_context_layers)
        ? aiField.rolling_context_layers
        : undefined
    if (rawLayers) {
      return rawLayers.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    }
    return undefined
  }, [activeEngineOption, mail.current.fields.ai_suggestion, rollingContextLayers])

  async function handleSaveCalendarEvent() {
    if (savingCalendar) return
    const summaryText = (draft.calendarSummary || title).trim()
    if (!summaryText) {
      setPrimeNotice('Enter a short summary for the calendar event.')
      return
    }
    if (!draft.calendarDate) {
      setPrimeNotice('Choose a date for the calendar event.')
      return
    }
    const localStart = new Date(`${draft.calendarDate}T${draft.calendarTime || formatLocalTimeInput()}:00`)
    if (!Number.isFinite(localStart.getTime())) {
      setPrimeNotice('Choose a valid date and time for the calendar event.')
      return
    }
    const startIso = localStart.toISOString()
    const endIso = new Date(localStart.getTime() + 60 * 60 * 1000).toISOString()
    const input: CreateCalendarEventInput = {
      title: summaryText,
      start_at: startIso,
      end_at: endIso,
      source_mail_id: mail.id,
      ...(isPatientClassified ? { is_phi: true } : {}),
      ...(draft.workspaces[0] ? { workspace: draft.workspaces[0] } : {}),
    }
    const targetMailId = mail.id
    setSavingCalendar(true)
    setPrimeNotice(null)
    try {
      const created = onQuickCalendar
        ? await onQuickCalendar(mail, input)
        : await createCalendarEvent(input)
      if (activeMailIdRef.current !== targetMailId) return
      setPrimePopover(null)
      if (!onQuickCalendar) {
        window.dispatchEvent(new CustomEvent('nambox:calendar-updated'))
      }
      if (created && created.id) {
        setSavedCalendarToast({ id: created.id, title: created.title, startAt: created.start_at })
      } else {
        setPrimeNotice(`Saved calendar event "${summaryText}" for ${formatLocalTime(startIso)}.`)
      }
    } catch (err) {
      if (activeMailIdRef.current === targetMailId) {
        setPrimeNotice(err instanceof Error ? err.message : 'Could not save calendar event.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId) {
        setSavingCalendar(false)
      }
    }
  }

  async function handleStageReplyFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0 || stagingReplyAtt) return
    const files = Array.from(fileList)
    const targetMailId = mail.id
    const gen = stagingGenRef.current
    setReplyAttachError(null)

    if (stagedReplyAttachments.length + files.length > REPLY_ATTACHMENT_MAX_COUNT) {
      setReplyAttachError(`You can attach up to ${REPLY_ATTACHMENT_MAX_COUNT} files per reply.`)
      return
    }
    const currentTotal = stagedReplyAttachments.reduce((acc, a) => acc + a.size_bytes, 0)
    let runningTotal = currentTotal
    for (const file of files) {
      if (file.size > REPLY_ATTACHMENT_MAX_FILE_BYTES) {
        setReplyAttachError(`"${file.name}" exceeds the 10 MiB per-file limit.`)
        return
      }
      runningTotal += file.size
      if (runningTotal > REPLY_ATTACHMENT_MAX_TOTAL_BYTES) {
        setReplyAttachError('Total reply attachments cannot exceed 18 MiB.')
        return
      }
    }

    setStagingReplyAtt(true)
    const stageFn = onStageReplyFile ?? ((f: File) => stageReplyAttachmentFile(f, { sourceRecordId: mail.id }))
    const added: StagedReplyAttachment[] = []
    try {
      for (const file of files) {
        const staged = await stageFn(file)
        if (activeMailIdRef.current !== targetMailId || stagingGenRef.current !== gen) {
          // Stale completion after mail switch / logout / CF re-auth: best-effort clean up if we switched mails.
          if (staged.id && activeMailIdRef.current !== targetMailId) {
            const deleteFn = onDeleteStagedAttachmentRef.current ?? deleteStagedAttachment
            void Promise.resolve(deleteFn(staged.id)).catch(() => {})
          }
          return
        }
        added.push(staged)
      }
    } catch (err) {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        setReplyAttachError(err instanceof Error ? err.message : 'Could not stage reply attachment.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        // Retain any files that already succeeded before a subsequent file failed so none are orphaned.
        if (added.length > 0) {
          setStagedReplyAttachments((prev) => {
            const next = [...prev, ...added]
            setDraft((d) => ({ ...d, replyAttachments: next }))
            return next
          })
        }
        setStagingReplyAtt(false)
        if (replyFileInputRef.current) replyFileInputRef.current.value = ''
      }
    }
  }

  async function handleStageOriginalAttachment(attSourceRef: string, attSizeBytes: number) {
    if (stagingReplyAtt) return
    const targetMailId = mail.id
    const gen = stagingGenRef.current
    setReplyAttachError(null)
    if (stagedReplyAttachments.length + 1 > REPLY_ATTACHMENT_MAX_COUNT) {
      setReplyAttachError(`You can attach up to ${REPLY_ATTACHMENT_MAX_COUNT} files per reply.`)
      return
    }
    if (attSizeBytes > REPLY_ATTACHMENT_MAX_FILE_BYTES) {
      setReplyAttachError('Attachment exceeds the 10 MiB per-file limit.')
      return
    }
    const currentTotal = stagedReplyAttachments.reduce((acc, a) => acc + a.size_bytes, 0)
    if (currentTotal + attSizeBytes > REPLY_ATTACHMENT_MAX_TOTAL_BYTES) {
      setReplyAttachError('Total reply attachments cannot exceed 18 MiB.')
      return
    }
    setStagingReplyAtt(true)
    const stageFromMailFn = onStageAttachmentFromMail ?? stageAttachmentFromMail
    try {
      const staged = await stageFromMailFn(mail.id, attSourceRef)
      if (activeMailIdRef.current !== targetMailId || stagingGenRef.current !== gen) {
        if (staged.id && activeMailIdRef.current !== targetMailId) {
          const deleteFn = onDeleteStagedAttachmentRef.current ?? deleteStagedAttachment
          void Promise.resolve(deleteFn(staged.id)).catch(() => {})
        }
        return
      }
      setStagedReplyAttachments((prev) => {
        if (prev.some((x) => x.id === staged.id)) return prev
        const next = [...prev, staged]
        setDraft((d) => ({ ...d, replyAttachments: next }))
        return next
      })
    } catch (err) {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        setReplyAttachError(err instanceof Error ? err.message : 'Could not attach file from original email.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        setStagingReplyAtt(false)
      }
    }
  }

  async function handleRemoveStagedReplyAttachment(id: string) {
    if (stagingReplyAtt) return
    const targetMailId = mail.id
    const gen = stagingGenRef.current
    setReplyAttachError(null)
    setStagingReplyAtt(true)
    const deleteFn = onDeleteStagedAttachment ?? deleteStagedAttachment
    try {
      await deleteFn(id)
      if (activeMailIdRef.current !== targetMailId || stagingGenRef.current !== gen) return
      setStagedReplyAttachments((prev) => {
        const next = prev.filter((a) => a.id !== id)
        setDraft((d) => ({ ...d, replyAttachments: next }))
        return next
      })
    } catch (err) {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        setReplyAttachError(err instanceof Error ? err.message : 'Could not remove staged attachment.')
      }
    } finally {
      if (activeMailIdRef.current === targetMailId && stagingGenRef.current === gen) {
        setStagingReplyAtt(false)
      }
    }
  }

  const transparencyNode = (
    <TransparencyAccordion
      mailId={mail.id}
      isPatientClassified={isPatientClassified}
      patientLocalOnly={patientLocalOnly}
      masked={masked}
      redactedPrompt={redactedPromptText}
      rawResponse={rawResponseText}
      customTerms={effectiveCodebookTerms}
      {...(resolvedRollingContextLayers ? { rollingContextLayers: resolvedRollingContextLayers } : {})}
      includeRollingContext={includeRollingContext}
      onToggleIncludeRollingContext={setIncludeRollingContext}
      onAddCustomTerm={handleAddCodebookTerm}
      onDeleteCustomTerm={handleDeleteCodebookTerm}
      onRerunWithNewRedaction={handleRerunWithEditedPrompt}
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
          {/* R3-12 & R3-13: 6 Colorful Pastel-Tile Prime Action Icons (1-click Unread/Delete/Spam + Unsubscribe/Snooze/Calendar) */}
          <div className={css.primeBar} role="toolbar" aria-label="Prime actions" data-testid="prime-actions-bar">
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={Boolean(draft.markUnread)}
              data-testid="prime-action-unread"
              onClick={() => {
                if (onQuickUnread) {
                  void onQuickUnread(mail)
                } else {
                  setDraft((prev) => ({ ...prev, markUnread: !prev.markUnread }))
                  setPrimeNotice(draft.markUnread ? 'Cleared Unread flag.' : 'Marked to keep Unread on approval.')
                }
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
                if (onQuickSpam) {
                  void onQuickSpam(mail)
                } else {
                  setPrimeNotice('Report Spam requires approval via Bin (30d) safety net — nothing executed automatically.')
                }
              }}
            >
              <span className={`${css.primeTile} ${css.tileAmber}`}><Icon name="alert" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelAmber}`}>Spam</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={primePopover === 'unsubscribe'}
              data-testid="prime-action-unsubscribe"
              onClick={() => setPrimePopover((p) => (p === 'unsubscribe' ? null : 'unsubscribe'))}
            >
              <span className={`${css.primeTile} ${css.tileTeal}`}><Icon name="unsubscribe" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelTeal}`}>Unsubscribe</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={primePopover === 'snooze'}
              data-testid="prime-action-snooze"
              onClick={() => {
                const next = primePopover === 'snooze' ? null : 'snooze'
                setPrimePopover(next)
                if (next === 'snooze') {
                  const now = new Date()
                  const defaultDate = formatLocalDateInput(now)
                  const defaultTime = formatLocalTimeInput(now)
                  setDraft((prev) => {
                    const nextDate = prev.snoozeDate || defaultDate
                    const nextTime = prev.snoozeTime || defaultTime
                    return {
                      ...prev,
                      snoozeDate: nextDate,
                      snoozeTime: nextTime,
                      snoozeUntil: prev.snoozeUntil || `${nextDate}T${nextTime}`,
                    }
                  })
                }
              }}
            >
              <span className={`${css.primeTile} ${css.tilePurple}`}><Icon name="clock" size={14} /></span>
              <span className={`${css.primeLabel} ${css.primeLabelPurple}`}>Snooze</span>
            </button>
            <button
              type="button"
              className={css.primeIconBtn}
              aria-pressed={primePopover === 'calendar'}
              data-testid="prime-action-calendar"
              onClick={() => {
                const next = primePopover === 'calendar' ? null : 'calendar'
                setPrimePopover(next)
                if (next === 'calendar') {
                  const now = new Date()
                  const defaultDate = formatLocalDateInput(now)
                  const defaultTime = formatLocalTimeInput(now)
                  setDraft((prev) => ({
                    ...prev,
                    calendarDate: prev.calendarDate || defaultDate,
                    calendarTime: prev.calendarTime || defaultTime,
                    calendarSummary: prev.calendarSummary || title,
                  }))
                }
              }}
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

      {/* Unsubscribe / Snooze / Calendar popovers */}
      {primePopover === 'unsubscribe' ? (
        <div className={css.primePopoverBar} data-testid="prime-unsubscribe-popover">
          <div className={css.zoneLabel}>Confirm Unsubscribe (approval-gated)</div>
          <div style={{ fontSize: 12.5, color: 'var(--text, #102A43)', display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span data-testid="unsubscribe-tier-label"><strong>{unsubscribePlan.tierLabel}</strong></span>
            <span data-testid="unsubscribe-target-domain" style={{ color: 'var(--text-3, #7488A0)' }}>
              Target domain: <strong>{unsubscribePlan.targetDomain}</strong> · {unsubscribePlan.methodLabel}
            </span>
            {unsubscribePlan.tier === 2 && sendAsAddresses.length === 0 ? (
              <span data-testid="unsubscribe-sendas-fallback" style={{ color: '#92400E', fontSize: 12 }}>
                No verified Send-As address configured — will fall back to Tier 3 (Local Mute + 30d Bin).
              </span>
            ) : null}
            {!onQuickUnsubscribe ? (
              <span data-testid="unsubscribe-unavailable-note" style={{ color: 'var(--text-3, #7488A0)', fontSize: 12 }}>
                Unsubscribe is not available in this view.
              </span>
            ) : null}
          </div>
          <div className={css.inlineRow}>
            <button
              type="button"
              className={css.primaryBtn}
              data-testid="confirm-unsubscribe-btn"
              disabled={!onQuickUnsubscribe}
              onClick={() => {
                if (!onQuickUnsubscribe) return
                setPrimePopover(null)
                void onQuickUnsubscribe(mail, unsubscribePlan)
              }}
            >
              Confirm Unsubscribe
            </button>
            <button type="button" className={css.secondaryBtn} onClick={() => setPrimePopover(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {primePopover === 'snooze' ? (
        <div className={css.primePopoverBar} data-testid="prime-snooze-popover">
          <div className={css.zoneLabel}>Snooze until</div>
          {!onQuickSnooze ? (
            <span data-testid="snooze-unavailable-note" style={{ color: 'var(--text-3, #7488A0)', fontSize: 12 }}>
              Snooze is not available in this view.
            </span>
          ) : null}
          <div className={css.inlineRow}>
            <input
              type="date"
              className={css.input}
              aria-label="Snooze date"
              value={draft.snoozeDate ?? ''}
              onChange={(e) => setDraft((prev) => ({
                ...prev,
                snoozeDate: e.target.value,
                snoozeUntil: e.target.value ? `${e.target.value}T${prev.snoozeTime || formatLocalTimeInput()}` : '',
              }))}
            />
            <input
              type="time"
              className={css.input}
              aria-label="Snooze time"
              value={draft.snoozeTime ?? ''}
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
            <button
              type="button"
              className={css.primaryBtn}
              data-testid="confirm-snooze-btn"
              disabled={!draft.snoozeDate || !onQuickSnooze}
              onClick={() => {
                if (!draft.snoozeDate || !onQuickSnooze) return
                const local = new Date(`${draft.snoozeDate}T${draft.snoozeTime || formatLocalTimeInput()}:00`)
                if (!Number.isFinite(local.getTime())) return
                if (local.getTime() <= Date.now()) {
                  setPrimeNotice('Choose a future date and time to snooze.')
                  return
                }
                setPrimeNotice(null)
                setPrimePopover(null)
                void onQuickSnooze(mail, local.toISOString(), draft.snoozeNote?.trim() || undefined)
              }}
            >
              Snooze
            </button>
            <button type="button" className={css.secondaryBtn} onClick={() => setPrimePopover(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {primePopover === 'calendar' ? (
        <div className={css.primePopoverBar} data-testid="prime-calendar-popover">
          <div className={css.zoneLabel}>Save Calendar event</div>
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
              value={draft.calendarTime ?? ''}
              onChange={(e) => setDraft((prev) => ({ ...prev, calendarTime: e.target.value }))}
            />
            <button
              type="button"
              className={css.primaryBtn}
              disabled={savingCalendar || !draft.calendarDate}
              data-testid="confirm-calendar-btn"
              onClick={() => void handleSaveCalendarEvent()}
            >
              {savingCalendar ? 'Saving…' : 'Save Event'}
            </button>
            <button type="button" className={css.secondaryBtn} onClick={() => setPrimePopover(null)}>
              Cancel
            </button>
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
        {savedCalendarToast ? (
          <div className={css.statusBanner} role="status" data-testid="calendar-saved-toast">
            <span>
              Saved event &ldquo;{savedCalendarToast.title}&rdquo; ({formatLocalTime(savedCalendarToast.startAt)}).
            </span>
            <a
              href={calendarEventIcsUrl(savedCalendarToast.id)}
              download
              className={css.calendarToastLink}
              data-testid="calendar-saved-toast-ics"
            >
              <Icon name="download" size={12} />
              <span>Download .ics</span>
            </a>
          </div>
        ) : null}
        {primeNotice ? (
          <div className={css.statusBanner} role="status">{primeNotice}</div>
        ) : null}
        {engineNotice ? (
          <div className={css.statusBanner} role="status" data-testid="engine-applied-notice">{engineNotice}</div>
        ) : null}
        {activeStorySuggestion && !storyBannerDismissed ? (
          <div
            className={`${css.storyLinkBanner} ${storyLinkedTitle ? css.storyLinkBannerLinked : ''}`}
            role="status"
            data-testid="story-link-banner"
          >
            <div className={css.storyLinkContent}>
              <Icon name={storyLinkedTitle ? 'check' : 'memory'} size={14} />
              <span className={css.storyLinkText}>
                {storyLinkedTitle ? (
                  <span data-testid="story-linked-confirmation">Linked to {storyLinkedTitle}</span>
                ) : (
                  <>
                    Matches open story: <strong>{activeStorySuggestion.title}</strong>
                    {activeStorySuggestion.reference_no ? ` (Ref ${activeStorySuggestion.reference_no})` : ''}
                  </>
                )}
              </span>
            </div>
            {!storyLinkedTitle ? (
              <div className={css.storyLinkActions}>
                <button
                  type="button"
                  className={css.storyLinkBtn}
                  data-testid="link-to-story-btn"
                  disabled={storyLinking}
                  onClick={() => void handleLinkToExistingStory()}
                >
                  {storyLinking ? 'Linking…' : 'Link to existing story'}
                </button>
                <button
                  type="button"
                  className={css.storyDismissBtn}
                  data-testid="dismiss-story-link-btn"
                  disabled={storyLinking}
                  onClick={() => setStoryBannerDismissed(true)}
                >
                  Dismiss
                </button>
              </div>
            ) : null}
            {storyLinkError ? (
              <div className={css.storyLinkError} role="alert">{storyLinkError}</div>
            ) : null}
          </div>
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
                  {isPatientClassified && !masked && !patientLocalOnly ? (
                    <span className={css.presidioBadge} data-testid="presidio-scrubbed-badge">
                      <Icon name="shield" size={11} />
                      <span>V2-01 Presidio scrubbed</span>
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className={css.askAiBtn}
                  disabled={aiBlockedByPolicy}
                  title={
                    aiBlockedByPolicy && isPatientClassified && patientLocalOnly
                      ? 'Local-Only AI for Patient mail is enabled in Settings'
                      : 'Ask AI to revise draft (never executes)'
                  }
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

              {reviseOpen && !aiBlockedByPolicy ? (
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

            <FinanceBridgeCard mail={mail} attachments={attachments} masked={isPhiMailForStory} />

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
                {!isIgnoreMode && !aiBlockedByPolicy ? (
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
                  onChange={(e) => {
                    markDirty('editableSummary')
                    setDraft((prev) => ({ ...prev, editableSummary: e.target.value }))
                  }}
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

              {!isCapture && !isPatientClassified && !masked ? (
                <div className={css.replyBoxStack} data-testid="quick-reply-controls">
                  <div className={css.quickReplyRow} role="group" aria-label="Quick reply intents">
                    {QUICK_REPLY_INTENTS.map((q) => (
                      <button
                        key={q.key}
                        type="button"
                        className={css.quickReplyPill}
                        disabled={redrafting}
                        data-testid={`quick-reply-pill-${q.key}`}
                        onClick={() => void handleRedraft({ intent: q.key })}
                      >
                        {q.label}
                      </button>
                    ))}
                  </div>
                  <div className={css.quickReplyPromptRow}>
                    <input
                      type="text"
                      className={css.input}
                      aria-label="Inline reply prompt"
                      data-testid="quick-reply-prompt-input"
                      placeholder="Custom reply prompt (e.g. ask for GST invoice)…"
                      value={quickReplyPrompt}
                      disabled={redrafting}
                      onChange={(e) => setQuickReplyPrompt(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && quickReplyPrompt.trim()) {
                          e.preventDefault()
                          void handleRedraft({ instruction: quickReplyPrompt.trim() })
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={css.secondaryBtn}
                      disabled={redrafting || !quickReplyPrompt.trim()}
                      data-testid="quick-reply-prompt-btn"
                      onClick={() => void handleRedraft({ instruction: quickReplyPrompt.trim() })}
                    >
                      {redrafting ? 'Drafting…' : 'Draft'}
                    </button>
                  </div>
                </div>
              ) : null}

              {!isCapture && decodeMismatch ? (
                <div className={css.decodeMismatchBanner} role="alert" data-testid="decode-mismatch-warning">
                  <Icon name="alert" size={14} />
                  <span>
                    Codebook decode mismatch: an unrecognized placeholder token was found in this draft. Edit the reply to resolve any unknown bracket token before sending.
                  </span>
                </div>
              ) : null}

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
                    onChange={(e) => {
                      const nextText = e.target.value
                      markDirty('replyText')
                      setDraft((prev) => ({ ...prev, replyText: nextText }))
                      if (decodeMismatch && !hasUnknownBracketToken(nextText)) {
                        setDecodeMismatch(false)
                      }
                    }}
                  />

                  {/* R3-18: Reply Attachments UI (+ Attach file, Attach from original email, staged chips) */}
                  {!isPatientClassified && !masked ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="reply-attachments-section">
                      <div className={css.replyAttachBar}>
                        <input
                          ref={replyFileInputRef}
                          type="file"
                          multiple
                          accept={REPLY_ATTACHMENT_ACCEPT}
                          className={css.replyAttachHiddenInput}
                          aria-label="Attach files to reply"
                          data-testid="reply-attach-file-input"
                          onChange={(e) => void handleStageReplyFiles(e.target.files)}
                        />
                        <button
                          type="button"
                          className={css.secondaryBtn}
                          disabled={stagingReplyAtt || stagedReplyAttachments.length >= REPLY_ATTACHMENT_MAX_COUNT}
                          data-testid="reply-attach-file-btn"
                          onClick={() => replyFileInputRef.current?.click()}
                        >
                          <Icon name="paperclip" size={12} />
                          <span>{stagingReplyAtt ? 'Staging…' : '+ Attach file'}</span>
                        </button>

                        {attachments.filter((a) => !a.quarantined).length > 0 ? (
                          <div className={css.replyAttachOriginalWrap} data-testid="attach-from-original-wrap">
                            <span className={css.attMeta}>Attach from original email:</span>
                            {attachments.filter((a) => !a.quarantined).map((origAtt) => {
                              const alreadyStaged = stagedReplyAttachments.some(
                                (s) => s.filename.toLowerCase() === origAtt.name.toLowerCase() && s.source === 'original_mail',
                              )
                              return (
                                <button
                                  key={origAtt.id}
                                  type="button"
                                  className={css.quickReplyPill}
                                  disabled={stagingReplyAtt || alreadyStaged || stagedReplyAttachments.length >= REPLY_ATTACHMENT_MAX_COUNT}
                                  data-testid={`attach-original-${origAtt.id}`}
                                  onClick={() => void handleStageOriginalAttachment(origAtt.sourceRef, origAtt.sizeBytes)}
                                >
                                  + {origAtt.name}
                                </button>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>

                      {replyAttachError ? (
                        <div className={css.retryBanner} role="alert" data-testid="reply-attach-error">
                          <Icon name="alert" size={13} />
                          <span>{replyAttachError}</span>
                        </div>
                      ) : null}

                      {stagedReplyAttachments.length > 0 ? (
                        <div className={css.stagedAttStrip} data-testid="staged-reply-attachments">
                          {stagedReplyAttachments.map((att) => (
                            <span
                              key={att.id}
                              className={css.stagedAttChip}
                              data-testid={`staged-reply-att-${att.id}`}
                            >
                              <Icon name="paperclip" size={11} />
                              <span>{att.filename}</span>
                              <span className={css.attMeta}>({formatBytes(att.size_bytes)})</span>
                              <button
                                type="button"
                                className={css.stagedAttRemoveBtn}
                                aria-label={`Remove ${att.filename}`}
                                disabled={stagingReplyAtt}
                                data-testid={`remove-staged-att-${att.id}`}
                                onClick={() => void handleRemoveStagedReplyAttachment(att.id)}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Clean single-row Reply mode + Gmail Disposition bar */}
              <div className={css.cardFooterSplit}>
                {!isCapture && !isPatientClassified ? (
                  <div className={css.segmented} role="radiogroup" aria-label="Reply send mode">
                    {REPLY_SEND_MODES.map((m) => {
                      const sendBlockedByMismatch = decodeMismatch && m.key === 'send'
                      return (
                        <button
                          key={m.key}
                          type="button"
                          role="radio"
                          disabled={sendBlockedByMismatch}
                          title={sendBlockedByMismatch ? 'Resolve unknown Codebook bracket token before sending' : m.label}
                          aria-checked={(draft.replySendMode ?? 'save_draft') === m.key}
                          className={`${css.pill} ${css.pillSolidBlueRadio}`}
                          data-testid={`reply-send-mode-${m.key}`}
                          onClick={() => {
                            if (sendBlockedByMismatch) return
                            markDirty('replySendMode')
                            setDraft((prev) => ({ ...prev, replySendMode: m.key }))
                          }}
                        >
                          {m.label}
                        </button>
                      )
                    })}
                  </div>
                ) : <span />}

                <div className={css.dispositionGroup}>
                  <span className={css.attMeta}>Email Disposition:</span>
                  <div className={css.segmented} role="radiogroup" aria-label="Email Disposition" data-testid="step-5a-disposition">
                    {DISPOSITIONS.map((d) => {
                      const lockedByIgnore = isIgnoreMode && d.key !== 'bin'
                      return (
                        <button
                          key={d.key}
                          type="button"
                          role="radio"
                          disabled={lockedByIgnore}
                          title={lockedByIgnore ? 'Ignore mode locks Email Disposition to Bin' : d.label}
                          aria-checked={draft.disposition === d.key}
                          className={css.pill}
                          onClick={() => {
                            markDirty('disposition')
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

              {unsubscribeRecommended ? (
                <div className={css.aiDraftNotice} role="note" data-testid="unsubscribe-recommended-note">
                  AI recommends unsubscribing from this sender — disposition set to Bin (30d).
                </div>
              ) : null}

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

                {proposedTaxonomyChips.length > 0 ? (
                  <div className={css.proposedTaxonomyStrip} data-testid="proposed-taxonomy-strip">
                    <span className={css.attMeta}>Suggested new:</span>
                    {proposedTaxonomyChips.map((item) => {
                      const chipKey = `${item.group}:${item.label.toLowerCase()}`
                      const slug = item.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')
                      return (
                        <button
                          key={chipKey}
                          type="button"
                          className={css.proposedTaxonomyChip}
                          disabled={creatingTaxonomyKey === chipKey}
                          data-testid={`proposed-taxonomy-chip-${item.group}-${slug}`}
                          onClick={() => void handleApplyProposedTaxonomy(item.group, item.label)}
                        >
                          <span>
                            {creatingTaxonomyKey === chipKey
                              ? `Creating ${item.label}…`
                              : `+ Create & apply ${item.group === 'nb_labels' ? 'label' : 'tag'}: ${item.label}`}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}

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
                      </div>

                      <div className={css.zone} data-testid="step-3-gmail">
                        <div className={css.zoneLabel}>Email Labels</div>
                        <div className={css.segmented} role="group" aria-label="Email Labels">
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
                            aria-label="Add Email label"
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
                          onChange={(next) => {
                            markDirty('nbLabels')
                            setDraft((prev) => ({ ...prev, nbLabels: next }))
                          }}
                          suggestions={nbLabelSuggestions}
                          placeholder="Type NB label + Enter or ,"
                          ariaLabel="NB labels"
                        />
                      </div>
                      <div className={css.zone} data-testid="categorisation-nb-tags">
                        <div className={css.zoneLabel}>NB Tags</div>
                        <TagChipInput
                          values={draft.tags}
                          onChange={(next) => {
                            markDirty('tags')
                            setDraft((prev) => ({ ...prev, tags: next }))
                          }}
                          suggestions={tagSuggestions}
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
                                onClick={() => {
                                  markDirty('priority')
                                  setDraft((prev) => ({ ...prev, priority: p.key }))
                                }}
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

        {commitBlockedByDecodeMismatch ? (
          <div className={css.retryBanner} role="alert" data-testid="decode-mismatch-commit-block">
            <span>Resolve the unknown Codebook bracket token in Reply or switch to Save Draft before approving Send.</span>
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
            disabled={commitBlocked}
            aria-label="Approve (Do it!)"
            data-testid="do-it-btn"
            onClick={() => handleCommitClick()}
          >
            Approve
          </button>

          <div className={css.splitBtnWrap}>
            <button
              type="button"
              className={css.approveNextBtn}
              disabled={commitBlocked}
              data-testid="approve-and-next-btn"
              onClick={() => handleCommitClick({ advanceNext: true })}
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
                  disabled={commitBlocked}
                  onClick={() => {
                    if (commitBlocked) return
                    setMenuOpen(false)
                    handleCommitClick({ advanceNext: true })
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
