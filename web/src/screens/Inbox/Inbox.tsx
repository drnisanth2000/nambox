// GB4 (V2-01, V2-02, V2-08, V2-36): Dense Gmail-style inline accordion Inbox with visual
// attachment thumbnails (.exe/.xlsm red quarantine lock), sticky drag-resizable collapsible
// right panel (preserving draft across collapse), 5-step Proposal Command Center, 1-click red
// Patient / Classified toggle wired to /api/v1/patient/*, keyboard triage, batch bar (zero
// batched Delete forever), race-safe 5s Undo toast (flushed on unmount), and quiet banners.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type {
  Budgets,
  DecodeMismatch,
  FacetOption,
  NamBoxApi,
  Proposal,
  RecordView,
  Rule,
  SlimRecordItem,
  Version,
} from '../../api/contract'
import {
  isGmailTabKey,
  isReadOnlyMailTab,
  labelsOfMailRecord,
  tabOfMailRecord,
  type GmailTabKey,
} from '../../api/mailV2'
import { fetchVerifiedSendAs } from '../../api/workflows'
import {
  addCustomCodebookTerm,
  AiApiError,
  deleteCustomCodebookTerm,
  fetchCustomCodebookTerms,
  getUnscoredCount,
  normalizeDisposition,
  normalizePriority,
  normalizeRetention,
  normalizeWinningEngine,
  redraftWithLiveAi,
  resummarizeWithLiveAi,
  reviseDraftWithLiveAi,
  runProposalsNow,
  trainMlApproved,
  type CustomCodebookTerm,
  type QuickReplyIntent,
} from '../../api/ai'
import { fetchAiProvidersList } from '../../api/settings'
import {
  createCalendarEvent,
  type CalendarEventItem,
  type CreateCalendarEventInput,
} from '../../api/wave4'
import {
  learnParserTemplate,
  recordParserTemplateOverride,
} from '../../api/wave5'
import type { LiveEvent } from '../../api/contract'
import { ApiError } from '../../api/errors'
import { CF_REAUTH_EVENT, namboxFetch } from '../../api/http/transport'
import { useApi, useNotifyWrite, useSwrCache, useV2Api, useWriteCount } from '../../app/ApiContext'
import { Icon } from '../../app/icons'
import { Link, navigate, useLocationSearch } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import {
  extractAttachments,
  formatBytes,
  ProposalCommandCenter,
  type EngineProposalOption,
  type GmailDisposition,
  type PartialFailureStep,
  type ProposalDraftState,
  type SimilarMailRef,
} from '../../components/ProposalCenter'
import {
  proposeAndApproveAction,
  snoozeMail,
  unsnoozeMail,
  type UnsubscribePlanInfo,
} from '../../api/wave3'
import { formatLocalTime } from '../../ui/formatTime'
import { BulkCleanupTab } from './BulkCleanupTab'
import { proposalSource } from './describe'
import { StudyPanel } from './StudyPanel'
import css from './Inbox.module.css'

export const INBOX_PAGE_SIZE = 100

function slimToRecordView(item: SlimRecordItem, loadedBody?: string): RecordView {
  return {
    id: item.id,
    kind: item.kind,
    current: {
      id: item.current_version_id,
      record_id: item.id,
      seq: item.seq,
      parent_version_id: null,
      trashed: item.trashed,
      fields: item.fields,
      body: loadedBody ?? item.snippet ?? (typeof item.fields.kept_summary === 'string' ? item.fields.kept_summary : ''),
      content_hash: item.content_hash,
      created_at: item.version_created_at,
      created_by: 'system',
      source: item.source as Version['source'],
    },
  }
}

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

/** Loads all pages of untriaged Quick Capture notes (`kind: 'note'`, `record_kind === 'capture'`) for Inbox triage (V2-37, Major #7). */
export async function loadCapturedNotes(api: NamBoxApi): Promise<RecordView[]> {
  try {
    const rows: RecordView[] = []
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const result = await api.queryRecords({ kinds: ['note'], limit: 100, cursor })
      rows.push(...result.rows)
      cursor = result.next_cursor
      if (cursor !== null && seen.has(cursor)) throw new Error('The capture list repeated a page')
      if (cursor !== null) seen.add(cursor)
    } while (cursor)
    return rows.filter(
      (r) =>
        !r.current.trashed
        && r.current.fields.record_kind === 'capture'
        && !isActionedRecord(r),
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

const ACTIONED_INBOX_STATES = new Set(['triaged', 'archived', 'done'])

function isCaptureRecord(r: RecordView): boolean {
  return r.kind === 'note' && r.current.fields.record_kind === 'capture'
}

function isHeldRecord(r: RecordView): boolean {
  const f = r.current.fields
  return (typeof f.held === 'string' && f.held.trim().length > 0) || f.sensitivity === 'vault'
}

function isActionedRecord(r: RecordView): boolean {
  if (r.current.trashed) return true
  const state = text(r.current.fields.inbox_state).trim().toLowerCase()
  return ACTIONED_INBOX_STATES.has(state)
}

function recordTimestampIso(r: RecordView): string {
  return text(r.current.fields.sent_at) || text(r.current.fields.received_at) || r.current.created_at
}

function bodySnippetOf(body: string): string {
  const clean = body.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean
}

function resolveSafeDisplay(
  r: RecordView,
  isPhi: boolean,
  ownerDecrypted: OwnerDecryptedContent | undefined,
): { title: string; sender: string; body: string; masked: boolean } {
  if (isHeldRecord(r)) {
    return {
      title: 'Held: possible patient mail',
      sender: '',
      body: '',
      masked: true,
    }
  }
  if (isPhi && !ownerDecrypted) {
    return {
      title: 'Patient / Classified (encrypted)',
      sender: 'Patient / Classified (encrypted)',
      body: 'Patient / Classified (encrypted)',
      masked: true,
    }
  }
  const isCapture = isCaptureRecord(r)
  const capSource = text(r.current.fields.source_channel) === 'iphone_shortcut'
    ? 'iPhone Shortcut'
    : 'Quick Capture'
  return {
    title: ownerDecrypted?.subject || text(r.current.fields.title) || (isCapture ? 'Quick Capture' : '(no subject)'),
    sender: isCapture
      ? capSource
      : (ownerDecrypted?.sender || text(r.current.fields.sender) || 'Unknown sender'),
    body: ownerDecrypted?.body ?? r.current.body,
    masked: false,
  }
}

const WORKSPACE_PILL_TINTS: Readonly<Record<string, string>> = {
  personal: '#7c3aed',
  company: '#16a34a',
  clinic: '#db2777',
  college: '#ea580c',
  practice: '#4f46e5',
  family: '#0d9488',
}

function workspacePillStyle(key: string): CSSProperties {
  const slug = key.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'default'
  const tint = WORKSPACE_PILL_TINTS[slug] ?? 'var(--accent)'
  return {
    background: `var(--pill-ws-${slug}-bg, color-mix(in srgb, ${tint} 16%, var(--surface, transparent)))`,
    color: `var(--pill-ws-${slug}-fg, var(--text))`,
  }
}

function mapRuleActionToDisposition(action: Rule['then']['action']): GmailDisposition | null {
  if (action === 'archive') return 'archive'
  if (action === 'trash') return 'bin'
  if (action === 'keep' || action === 'reply') return 'keep'
  return null
}

function parseFieldEngineSuggestion(
  raw: unknown,
  engine: EngineProposalOption['engine'],
  label: string,
): EngineProposalOption | null {
  let resolved: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      resolved = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) return null
  const obj = resolved as Record<string, unknown>
  const workspaces = Array.isArray(obj.workspaces)
    ? obj.workspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : typeof obj.workspace === 'string' && obj.workspace.trim()
      ? [obj.workspace.trim()]
      : []
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []
  const emailLabels = Array.isArray(obj.email_labels)
    ? obj.email_labels.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined
  const nbLabels = Array.isArray(obj.nb_labels)
    ? obj.nb_labels.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined
  const normDisp = normalizeDisposition(obj.disposition)
  const disposition: GmailDisposition | null = normDisp.disposition ?? null
  const unsubscribeRecommended = normDisp.unsubscribeRecommended === true ? true : undefined
  const rationale = typeof obj.rationale === 'string' ? obj.rationale : undefined
  const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
    ? obj.confidence
    : undefined
  const redactedPrompt = typeof obj.redactedPrompt === 'string'
    ? obj.redactedPrompt
    : typeof obj.redacted_prompt === 'string'
      ? obj.redacted_prompt
      : undefined
  const rawResponse = typeof obj.rawResponse === 'string'
    ? obj.rawResponse
    : typeof obj.raw_response === 'string'
      ? obj.raw_response
      : undefined
  const planSentence = typeof obj.plan_sentence === 'string' ? obj.plan_sentence : undefined
  const summary = typeof obj.summary === 'string' ? obj.summary : undefined
  const retention = normalizeRetention(obj.retention)
  const priority = normalizePriority(obj.priority)
  const proposedNewTaxonomy = obj.proposed_new_taxonomy && typeof obj.proposed_new_taxonomy === 'object' && !Array.isArray(obj.proposed_new_taxonomy)
    ? (obj.proposed_new_taxonomy as EngineProposalOption['proposed_new_taxonomy'])
    : undefined
  const needsReply = typeof obj.needs_reply === 'boolean' ? obj.needs_reply : undefined
  const replySendMode = obj.reply_send_mode === 'save_draft' || obj.reply_send_mode === 'send' || obj.reply_send_mode === 'leave_it'
    ? obj.reply_send_mode
    : undefined
  const replyDraft = typeof obj.reply_draft === 'string'
    ? obj.reply_draft
    : typeof obj.draft_reply === 'string'
      ? obj.draft_reply
      : undefined
  const winningEngine = normalizeWinningEngine(obj.winning_engine)
  const decodeMismatch = obj.decode_mismatch === true ? true : undefined
  const assistantNote = typeof obj.assistant_note === 'string' ? obj.assistant_note : undefined
  const rawContextLayers = Array.isArray(obj.context_layers_used)
    ? obj.context_layers_used
    : Array.isArray(obj.rolling_context_layers)
      ? obj.rolling_context_layers
      : undefined
  const contextLayersUsed = rawContextLayers
    ? rawContextLayers.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined

  if (workspaces.length === 0 && tags.length === 0 && !disposition && !rationale && !summary && !planSentence && !replyDraft) return null
  return {
    engine,
    label,
    status: 'ready',
    workspaces,
    tags,
    disposition,
    ...(rationale ? { rationale } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(redactedPrompt ? { redactedPrompt } : {}),
    ...(rawResponse ? { rawResponse } : {}),
    ...(planSentence ? { plan_sentence: planSentence } : {}),
    ...(summary ? { summary } : {}),
    ...(retention ? { retention } : {}),
    ...(priority ? { priority } : {}),
    ...(emailLabels ? { email_labels: emailLabels } : {}),
    ...(nbLabels ? { nb_labels: nbLabels } : {}),
    ...(proposedNewTaxonomy ? { proposed_new_taxonomy: proposedNewTaxonomy } : {}),
    ...(needsReply !== undefined ? { needs_reply: needsReply } : {}),
    ...(replySendMode ? { reply_send_mode: replySendMode } : {}),
    ...(replyDraft ? { reply_draft: replyDraft } : {}),
    ...(winningEngine ? { winning_engine: winningEngine } : {}),
    ...(decodeMismatch ? { decode_mismatch: decodeMismatch } : {}),
    ...(unsubscribeRecommended ? { unsubscribe_recommended: unsubscribeRecommended } : {}),
    ...(assistantNote ? { assistant_note: assistantNote } : {}),
    ...(contextLayersUsed ? { context_layers_used: contextLayersUsed } : {}),
  }
}

function buildEngineProposalsForRecord(
  record: RecordView,
  suggestions: readonly Proposal[],
  rules: readonly Rule[],
  masked: boolean,
): EngineProposalOption[] {
  if (masked) {
    return [
      { engine: 'ai', label: 'Generative AI', status: 'not_run', workspaces: [], tags: [], disposition: null },
      { engine: 'decision', label: 'Decision Model', status: 'not_run', workspaces: [], tags: [], disposition: null },
      { engine: 'ml', label: 'Local ML', status: 'not_run', workspaces: [], tags: [], disposition: null },
      { engine: 'rules', label: 'Plain Code / Rules', status: 'not_run', workspaces: [], tags: [], disposition: null },
    ]
  }
  const fields = record.current.fields
  const pendingSuggestions = suggestions.filter((p) => p.state === 'pending')

  // 1. Generative AI
  const aiFromField = parseFieldEngineSuggestion(fields.ai_suggestion, 'ai', 'Generative AI')
  const aiProposal = pendingSuggestions.find((p) => p.origin === 'agent')
  let aiOption: EngineProposalOption = aiFromField ?? {
    engine: 'ai',
    label: 'Generative AI',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }
  if (!aiFromField && aiProposal) {
    const item = aiProposal.items.find((i) => i.record_id === record.id)
    const ws = Array.isArray(item?.fields.workspace_tags)
      ? (item.fields.workspace_tags as string[])
      : []
    aiOption = {
      engine: 'ai',
      label: 'Generative AI',
      status: 'ready',
      workspaces: ws,
      tags: [],
      disposition: null,
      rationale: aiProposal.rationale,
    }
  }

  // 2. Decision Model
  const decisionFromField = parseFieldEngineSuggestion(
    fields.decision_suggestion ?? fields.decision_model,
    'decision',
    'Decision Model',
  )
  const decisionOption: EngineProposalOption = decisionFromField ?? {
    engine: 'decision',
    label: 'Decision Model',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }

  // 3. Local ML
  const mlFromField = parseFieldEngineSuggestion(
    fields.ml_suggestion,
    'ml',
    'Local ML',
  )
  const mlOption: EngineProposalOption = mlFromField ?? {
    engine: 'ml',
    label: 'Local ML',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }

  // 4. Plain Code / Rules
  const ruleFromField = parseFieldEngineSuggestion(fields.rule_suggestion, 'rules', 'Plain Code / Rules')
  const ruleProposal = pendingSuggestions.find((p) => p.origin === 'rule')
  const senderLower = text(fields.sender).toLowerCase()
  const titleLower = text(fields.title).toLowerCase()
  const matchedRule = rules.find((r) => {
    if (!r.enabled) return false
    const senderMatch = r.when.sender ? senderLower.includes(r.when.sender.toLowerCase()) : true
    const subjectMatch = r.when.subject_has ? titleLower.includes(r.when.subject_has.toLowerCase()) : true
    return Boolean(r.when.sender || r.when.subject_has) && senderMatch && subjectMatch
  })

  let rulesOption: EngineProposalOption = ruleFromField ?? {
    engine: 'rules',
    label: 'Plain Code / Rules',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }
  if (!ruleFromField && ruleProposal) {
    const item = ruleProposal.items.find((i) => i.record_id === record.id)
    const ws = Array.isArray(item?.fields.workspace_tags)
      ? (item.fields.workspace_tags as string[])
      : []
    rulesOption = {
      engine: 'rules',
      label: 'Plain Code / Rules',
      status: 'ready',
      workspaces: ws,
      tags: [],
      disposition: null,
      rationale: ruleProposal.rationale,
    }
  } else if (!ruleFromField && matchedRule) {
    rulesOption = {
      engine: 'rules',
      label: 'Plain Code / Rules',
      status: 'ready',
      workspaces: matchedRule.then.add_tags,
      tags: [],
      disposition: mapRuleActionToDisposition(matchedRule.then.action),
      rationale: matchedRule.name,
    }
  }

  return [aiOption, decisionOption, mlOption, rulesOption]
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
  /** Optional custom undo handler (e.g. calling unsnoozeMail after immediate snoozeMail). */
  onUndo?: () => void | Promise<void>
}

interface OwnerDecryptedContent {
  subject: string
  body: string
  sender: string
}

export interface InboxProps {
  activeTab?: GmailTabKey
  activeLabel?: string | null
  activeNbLabel?: string | null
  availableLabels?: readonly string[]
  availableNbLabels?: readonly { key: string; label: string }[]
  availableTags?: readonly { key: string; label: string }[]
  onSelectTab?: (tab: GmailTabKey) => void
  onSelectLabel?: (label: string | null) => void
  onSelectNbLabel?: (nbLabel: string | null) => void
  hideWorkspaceChips?: boolean
}

const MIN_PANEL_WIDTH = 380
const MAX_PANEL_WIDTH = 760
const DEFAULT_PANEL_WIDTH = 560
const RIGHT_PANEL_WIDTH_KEY = 'nambox.ui.rightPanelWidth'
const RIGHT_PANEL_COLLAPSED_KEY = 'nambox.ui.rightPanelCollapsed'

type InboxTriageTab = 'needs_you' | 'ready' | 'promotions' | 'bulk_cleanup'
type PriorityFilter = 'all' | 'high' | 'medium' | 'low'

function loadPersistedRightPanelWidth(): number {
  try {
    const raw = window.localStorage?.getItem(RIGHT_PANEL_WIDTH_KEY)
    const n = raw ? Number(raw) : NaN
    if (Number.isFinite(n)) return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(n)))
  } catch {
    // ignore storage errors
  }
  return DEFAULT_PANEL_WIDTH
}

function loadPersistedRightPanelCollapsed(): boolean {
  try {
    return window.localStorage?.getItem(RIGHT_PANEL_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

function priorityOfRecord(r: RecordView): 'high' | 'medium' | 'low' {
  const raw = text(r.current.fields.priority).toLowerCase()
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw
  if (r.current.fields.sensitivity === 'phi' || r.current.fields.patient_classified === true) return 'high'
  const title = text(r.current.fields.title).toLowerCase()
  if (/\b(urgent|asap|overdue|invoice|payment|billing|deadline|tax)\b/.test(title)) return 'high'
  if (/\b(newsletter|digest|unsubscribe|offer|promo|sale)\b/.test(title)) return 'low'
  return 'medium'
}

function checkCompactViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(max-width: 1023px)').matches
}

export function Inbox({
  activeTab: propTab,
  activeLabel: propLabel,
  activeNbLabel: propNbLabel,
  availableLabels = [],
  availableNbLabels = [],
  availableTags = [],
  onSelectTab,
  onSelectLabel,
  onSelectNbLabel,
  hideWorkspaceChips = false,
}: InboxProps = {}) {
  const api = useApi()
  const v2Api = useV2Api()
  const cache = useSwrCache()
  const notifyWrite = useNotifyWrite()
  const writes = useWriteCount()
  const search = useLocationSearch()
  const params = new URLSearchParams(search)
  const rawTab = params.get('tab')
  const activeTab: GmailTabKey = propTab ?? (isGmailTabKey(rawTab) ? rawTab : 'primary')
  const activeLabel = propLabel !== undefined ? propLabel : (params.get('email_label') || params.get('label') || null)
  const activeNbLabel = propNbLabel !== undefined ? propNbLabel : (params.get('nb_label') || null)
  const readOnlyTab = isReadOnlyMailTab(activeTab)

  const [page, setPage] = useState(1)
  const [pageCursors, setPageCursors] = useState<Array<string | null>>([null])
  const currentCursor = pageCursors[page - 1] ?? null
  const [loadedBodies, setLoadedBodies] = useState<Record<string, string>>({})
  const [localRecordPatches, setLocalRecordPatches] = useState<
    Record<
      string,
      {
        baseSeq: number
        baseVersionId: string
        aiSuggestionPatch: Record<string, unknown>
        versionId?: string
        contentHash?: string
      }
    >
  >({})
  const loadingBodiesRef = useRef<Set<string>>(new Set())
  const bodyEpochRef = useRef(0)
  const reauthPendingRef = useRef(false)
  const [customCodebookTerms, setCustomCodebookTerms] = useState<CustomCodebookTerm[]>([])
  const [sendAsAddresses, setSendAsAddresses] = useState<string[]>([])
  const [sendAsIdentities, setSendAsIdentities] = useState<Array<{ workspace: string; address: string }>>([])
  const [patientLocalOnly, setPatientLocalOnly] = useState(false)
  const [unscoredInboxCount, setUnscoredInboxCount] = useState<number | null>(null)
  const [batchProgress, setBatchProgress] = useState<{ jobId: string; done: number; total: number } | null>(null)
  const [runningProposals, setRunningProposals] = useState(false)
  const runningProposalsRef = useRef(false)
  runningProposalsRef.current = runningProposals
  const mailReloadRef = useRef<(() => void) | null>(null)

  const refreshUnscoredCount = useCallback(() => {
    const epoch = bodyEpochRef.current
    void getUnscoredCount({ silent401: true })
      .then((res) => {
        if (!mountedRef.current || bodyEpochRef.current !== epoch) return
        if (typeof res.unscored_inbox === 'number') {
          setUnscoredInboxCount(res.unscored_inbox)
        }
        if (res.running === true) {
          const done = typeof res.processed === 'number' ? res.processed : 0
          const total = typeof res.total === 'number' && res.total > 0 ? res.total : Math.max(done, 25)
          setRunningProposals(true)
          setBatchProgress((prev) => ({ jobId: prev?.jobId ?? 'active', done, total }))
        } else if (res.running === false && runningProposalsRef.current) {
          setBatchProgress(null)
          setRunningProposals(false)
          mailReloadRef.current?.()
          if (res.budget_paused === true || res.status === 'budget_paused') {
            setSyncNotice('AI scoring paused — budget limit reached. Review Budgets in Settings.')
          } else {
            const done = typeof res.processed === 'number' ? res.processed : 0
            const skippedText = typeof res.skipped_phi === 'number' && res.skipped_phi > 0
              ? `; skipped ${res.skipped_phi} Patient / Classified`
              : ''
            setSyncNotice(`Scored ${done} mail(s) across engines${skippedText}.`)
          }
        }
      })
      .catch(() => {
        // Stand-in / unauthenticated harnesses without /api/v1/proposals/unscored-count
      })
  }, [])

  // R24/R25/R3-10: Load tenant custom Codebook terms, patient AI policy & verified Send-As addresses on mount.
  useEffect(() => {
    let active = true
    const epoch = bodyEpochRef.current
    void fetchCustomCodebookTerms({ silent401: true })
      .then((terms) => {
        if (active && bodyEpochRef.current === epoch) setCustomCodebookTerms(terms)
      })
      .catch(() => {
        // Stand-in / unauthenticated harnesses without /api/v1/codebook/custom-terms
      })
    void fetchAiProvidersList({ silent401: true })
      .then((res) => {
        if (active && bodyEpochRef.current === epoch && typeof res.patient_local_only === 'boolean') {
          setPatientLocalOnly(res.patient_local_only)
        }
      })
      .catch(() => {
        // Stand-in / unauthenticated harnesses
      })
    void namboxFetch('/api/v1/workflows/send-as', { method: 'GET' }, { readOnly: true })
      .then(async (res) => {
        if (!res.ok) return
        const data = (await res.json()) as { identities?: Array<{ workspace?: string; address?: string }> }
        if (active && bodyEpochRef.current === epoch && Array.isArray(data.identities)) {
          const parsed = data.identities
            .map((i) => ({
              workspace: typeof i?.workspace === 'string' ? i.workspace.trim() : '',
              address: typeof i?.address === 'string' ? i.address.trim() : '',
            }))
            .filter((i) => i.address.length > 0)
          setSendAsIdentities(parsed)
          setSendAsAddresses(parsed.map((i) => i.address))
        }
      })
      .catch(() => {
        // Stand-in / unauthenticated harnesses
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    refreshUnscoredCount()
  }, [refreshUnscoredCount, writes])

  // V2-25 (Major #5 + Qodo #4 + R3-02 + CR Major): Deterministically wipe cached plaintext bodies, decrypted PHI views,
  // declassify modal target, local patches & custom terms on logout, 401, CF re-auth, device revoke, or record erase.
  useEffect(() => {
    const clearAll = () => {
      bodyEpochRef.current += 1
      loadingBodiesRef.current.clear()
      loadingPhiIdsRef.current.clear()
      setLoadedBodies({})
      setLocalRecordPatches({})
      setLoadingBodyIds(new Set())
      setOwnerDecryptedViews((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      setDeclassifyTarget(null)
      setCustomCodebookTerms([])
      setSendAsAddresses([])
      setSendAsIdentities([])
      setPatientLocalOnly(false)
      setUnscoredInboxCount(null)
      setBatchProgress(null)
      setRunningProposals(false)
    }
    const onCfReauth = () => {
      reauthPendingRef.current = true
      clearAll()
    }
    const onErased = (ev: Event) => {
      bodyEpochRef.current += 1
      const detail = (ev as CustomEvent<{ record_id?: string }>).detail
      const erasedId = detail?.record_id
      if (erasedId) {
        loadingPhiIdsRef.current.delete(erasedId)
        for (const key of Array.from(loadingBodiesRef.current)) {
          if (key.startsWith(`${erasedId}:`)) loadingBodiesRef.current.delete(key)
        }
        setLoadingBodyIds((prev) => {
          if (!prev.has(erasedId)) return prev
          const next = new Set(prev)
          next.delete(erasedId)
          return next
        })
        setLoadedBodies((prev) => {
          let changed = false
          const next = { ...prev }
          for (const key of Object.keys(next)) {
            if (key.startsWith(`${erasedId}:`)) {
              delete next[key]
              changed = true
            }
          }
          return changed ? next : prev
        })
        setLocalRecordPatches((prev) => {
          if (!(erasedId in prev)) return prev
          const next = { ...prev }
          delete next[erasedId]
          return next
        })
        setOwnerDecryptedViews((prev) => {
          if (!(erasedId in prev)) return prev
          const next = { ...prev }
          delete next[erasedId]
          return next
        })
        setDeclassifyTarget((prev) => (prev?.id === erasedId ? null : prev))
      } else {
        clearAll()
      }
    }
    window.addEventListener('nambox:logout', clearAll)
    window.addEventListener('nambox:unauthorized', clearAll)
    window.addEventListener(CF_REAUTH_EVENT, onCfReauth)
    window.addEventListener('nambox:device-revoked', clearAll)
    window.addEventListener('nambox:record-erased', onErased)
    return () => {
      window.removeEventListener('nambox:logout', clearAll)
      window.removeEventListener('nambox:unauthorized', clearAll)
      window.removeEventListener(CF_REAUTH_EVENT, onCfReauth)
      window.removeEventListener('nambox:device-revoked', clearAll)
      window.removeEventListener('nambox:record-erased', onErased)
    }
  }, [])

  const registry = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const mailCacheKey = `inbox:mail:${readOnlyTab ? 'ro' : 'active'}:el=${activeLabel ?? ''}:nb=${activeNbLabel ?? ''}:p${page}:${currentCursor ?? 'first'}`
  const mail = useApiData(
    async () => ({
      requestedCursor: currentCursor,
      data: await v2Api.queryRecordsSlim({
        kinds: ['mail'],
        limit: INBOX_PAGE_SIZE,
        cursor: currentCursor,
        inbox_only: !readOnlyTab,
        ...(activeLabel ? { email_label: activeLabel } : {}),
        ...(activeNbLabel ? { nb_label: activeNbLabel } : {}),
      }),
    }),
    [v2Api, currentCursor, readOnlyTab, activeLabel, activeNbLabel],
    { cacheKey: mailCacheKey },
  )
  const captures = useApiData(loadCapturedNotes, [], { cacheKey: 'inbox:captures' })
  const proposals = useApiData((a) => a.listProposals(), [], { cacheKey: 'inbox:proposals' })
  const rulesData = useApiData((a) => a.listRules(), [], { cacheKey: 'inbox:rules' })
  const [triagedCaptureIds, setTriagedCaptureIds] = useState<Set<string>>(() => new Set())
  const [actionedIds, setActionedIds] = useState<Set<string>>(() => new Set())
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(checkCompactViewport)
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false)

  // Major #3: Only advance pageCursors when mail.data matches currentCursor (never on stale keepPreviousData).
  const isCurrentPageResponse = mail.data !== undefined && mail.data.requestedCursor === currentCursor
  const nextCursor = isCurrentPageResponse ? (mail.data?.data.next_cursor ?? null) : null
  useEffect(() => {
    if (!isCurrentPageResponse) return
    if (!nextCursor) {
      setPageCursors((prev) => (prev.length <= page ? prev : prev.slice(0, page)))
      return
    }
    if (nextCursor === currentCursor) return
    setPageCursors((prev) => {
      if (prev[page] === nextCursor) return prev
      const copy = prev.slice(0, page)
      copy[page] = nextCursor
      return copy
    })
  }, [isCurrentPageResponse, nextCursor, currentCursor, page])

  const [view, setView] = useState<string | null>(null)
  const [triageTab, setTriageTab] = useState<InboxTriageTab>(() => (activeTab === 'promotions' ? 'promotions' : 'needs_you'))
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>('all')
  const [loadingBodyIds, setLoadingBodyIds] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const selectedIdRef = useRef<string | null>(selected)
  selectedIdRef.current = selected
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set())
  const [hiddenMailIds, setHiddenMailIds] = useState<Set<string>>(() => new Set())
  const [patientOverrides, setPatientOverrides] = useState<Record<string, boolean>>({})
  const [ownerDecryptedViews, setOwnerDecryptedViews] = useState<Record<string, OwnerDecryptedContent>>({})
  const [declassifyTarget, setDeclassifyTarget] = useState<RecordView | null>(null)
  const [panelWidth, setPanelWidth] = useState<number>(() => loadPersistedRightPanelWidth())
  const panelWidthRef = useRef(panelWidth)
  panelWidthRef.current = panelWidth
  const [panelCollapsed, setPanelCollapsed] = useState<boolean>(() => loadPersistedRightPanelCollapsed())
  const setPersistedPanelCollapsed = useCallback((next: boolean) => {
    setPanelCollapsed(next)
    try {
      window.localStorage?.setItem(RIGHT_PANEL_COLLAPSED_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }, [])
  useEffect(() => {
    setTriageTab((prev) => (activeTab === 'promotions' ? 'promotions' : prev === 'promotions' ? 'needs_you' : prev))
  }, [activeTab])
  const [commitTrigger, setCommitTrigger] = useState(0)
  const [failedStep, setFailedStep] = useState<PartialFailureStep | null>(null)

  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null)
  const mobileDrawerCloseRef = useRef<HTMLButtonElement | null>(null)
  const lastRowTriggerRef = useRef<HTMLElement | null>(null)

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

  // Responsive viewport detection for <=1023px mobile bottom-sheet drawer
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 1023px)')
    const sync = () => {
      setIsCompactViewport(mq.matches)
      if (!mq.matches) setMobileDrawerOpen(false)
    }
    sync()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync)
      return () => mq.removeEventListener('change', sync)
    }
    return undefined
  }, [])

  // Reset pagination to page 1 when switching tabs, labels, workspace filter, triage tab, priority, or search
  useEffect(() => {
    setPage(1)
    setPageCursors([null])
  }, [activeTab, activeLabel, activeNbLabel, view, triageTab, priorityFilter, search])

  const closeMobileDrawer = useCallback(() => {
    setMobileDrawerOpen(false)
    lastRowTriggerRef.current?.focus?.()
  }, [])

  // Manage focus trap and Escape key for mobile bottom-sheet Action drawer (Major #6)
  useEffect(() => {
    if (!mobileDrawerOpen) return
    mobileDrawerCloseRef.current?.focus()
    const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const onKeyDown = (e: KeyboardEvent) => {
      // Do not close the drawer if a nested modal (e.g. Delete forever or Declassify confirm) is open above it.
      if (document.querySelectorAll('[role="dialog"]').length > 1) return
      if (e.key === 'Escape') {
        e.preventDefault()
        closeMobileDrawer()
        return
      }
      if (e.key === 'Tab') {
        const container = mobileDrawerRef.current
        if (!container) return
        const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
          .filter((el) => !el.closest('[hidden]'))
        if (focusables.length === 0) return
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileDrawerOpen, closeMobileDrawer])

  const tagOptions: FacetOption[] = useMemo(
    () => [...(registry.data?.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])]
      .sort((a, b) => a.position - b.position),
    [registry.data],
  )
  const labelOf = useCallback(
    (key: string) => tagOptions.find((o) => o.key === key)?.label ?? key,
    [tagOptions],
  )

  const parseSuggestionObject = useCallback((raw: unknown): Record<string, unknown> => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return {}
      try {
        const parsed = JSON.parse(trimmed) as unknown
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, unknown>) }
          : {}
      } catch {
        return {}
      }
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return { ...(raw as Record<string, unknown>) }
    }
    return {}
  }, [])

  const slimItems = useMemo(
    () =>
      (mail.data?.data.items ?? [])
        .filter((m) => !m.trashed)
        .map((m) => {
          const patch = localRecordPatches[m.id]
          if (!patch) return m
          const matchesKnownVersion =
            m.seq <= patch.baseSeq
            && (m.current_version_id === patch.baseVersionId
              || (patch.versionId !== undefined && m.current_version_id === patch.versionId))
          if (!matchesKnownVersion) return m
          const existingAi = parseSuggestionObject(m.fields.ai_suggestion)
          return {
            ...m,
            ...(patch.versionId ? { current_version_id: patch.versionId } : {}),
            ...(patch.contentHash ? { content_hash: patch.contentHash } : {}),
            fields: {
              ...m.fields,
              ai_suggestion: { ...existingAi, ...patch.aiSuggestionPatch },
            },
          }
        }),
    [mail.data, localRecordPatches, parseSuggestionObject],
  )
  const all = useMemo(
    () => slimItems.map((m) => slimToRecordView(m, loadedBodies[`${m.id}:${m.current_version_id}`])),
    [slimItems, loadedBodies],
  )

  // R1 + Major #5 + Qodo #4/#7: Fetch full email body on demand via GET /api/v1/records/:id/body when selected or expanded.
  // Keyed by recordId:versionId, bounded to 25 entries, guarded by bodyEpochRef, and checks canonical SlimRecordItem.sensitivity.
  useEffect(() => {
    const ids = [selected, expandedId].filter((id): id is string => Boolean(id))
    for (const id of ids) {
      const slim = slimItems.find((s) => s.id === id)
      const row = all.find((r) => r.id === id)
      if (!slim || !row) continue
      const cacheKey = `${id}:${slim.current_version_id}`
      if (loadedBodies[cacheKey] !== undefined || loadingBodiesRef.current.has(cacheKey)) continue
      const isHeldOrPhi =
        slim.sensitivity === 'phi'
        || slim.sensitivity === 'vault'
        || typeof slim.fields.held === 'string'
      if (isCaptureRecord(row) || isHeldOrPhi) continue
      loadingBodiesRef.current.add(cacheKey)
      setLoadingBodyIds((prev) => {
        const next = new Set(prev)
        next.add(id)
        return next
      })
      const fetchEpoch = bodyEpochRef.current
      void v2Api
        .getRecordBody(id)
        .then((res) => {
          if (mountedRef.current && bodyEpochRef.current === fetchEpoch && res.version_id === slim.current_version_id) {
            setLoadedBodies((prev) => {
              if (prev[cacheKey] === res.body) return prev
              const next: Record<string, string> = { ...prev, [cacheKey]: res.body }
              const keys = Object.keys(next)
              while (keys.length > 25) {
                const oldest = keys.shift()
                if (oldest && oldest !== cacheKey) delete next[oldest]
              }
              return next
            })
          }
        })
        .catch(() => { /* fallback to snippet if body fetch fails */ })
        .finally(() => {
          loadingBodiesRef.current.delete(cacheKey)
          if (mountedRef.current) {
            const stillLoadingSameRecord = Array.from(loadingBodiesRef.current).some((k) => k.startsWith(`${id}:`))
            if (!stillLoadingSameRecord) {
              setLoadingBodyIds((prev) => {
                if (!prev.has(id)) return prev
                const next = new Set(prev)
                next.delete(id)
                return next
              })
            }
          }
        })
    }
  }, [selected, expandedId, slimItems, all, loadedBodies, v2Api])

  const visibleCaptures = useMemo(
    () => (captures.data ?? []).filter(
      (cap) => !triagedCaptureIds.has(cap.id)
        && !actionedIds.has(cap.id)
        && !hiddenMailIds.has(cap.id)
        && !isActionedRecord(cap),
    ),
    [captures.data, triagedCaptureIds, actionedIds, hiddenMailIds],
  )
  const byTabAndLabel = useMemo(
    () => {
      const mailRows = all.filter((m) => {
        // CR #31: Hide pending/in-flight/actioned mails only on actionable tabs, never hiding them in Bin/Spam.
        if (!readOnlyTab && (hiddenMailIds.has(m.id) || actionedIds.has(m.id) || isActionedRecord(m))) {
          return false
        }
        if (tabOfMailRecord(m) !== activeTab) return false
        if (activeLabel) {
          const needle = activeLabel.toLowerCase()
          const matchesLabel = labelsOfMailRecord(m).some((l) => l.toLowerCase() === needle)
            || tagsOf(m).some((t) => t.toLowerCase() === needle)
          if (!matchesLabel) return false
        }
        return true
      })
      if (activeTab !== 'primary' || readOnlyTab || page > 1) return mailRows
      const captureRows = visibleCaptures.filter((cap) => {
        if (activeLabel) {
          const needle = activeLabel.toLowerCase()
          if (!tagsOf(cap).some((t) => t.toLowerCase() === needle)) return false
        }
        if (activeNbLabel) {
          const needle = activeNbLabel.toLowerCase()
          const rawNbLabels = Array.isArray(cap.current.fields.nb_labels)
            ? cap.current.fields.nb_labels.filter((x): x is string => typeof x === 'string')
            : []
          const singleNb = typeof cap.current.fields.nb_label === 'string' ? cap.current.fields.nb_label : ''
          const matchesNb = rawNbLabels.some((l) => l.trim().toLowerCase() === needle)
            || singleNb.trim().toLowerCase() === needle
          if (!matchesNb) return false
        }
        return true
      })
      if (captureRows.length === 0) return mailRows
      // Place untriaged Quick Captures cleanly inside Inbox page 1 alongside emails
      return [...captureRows, ...mailRows]
    },
    [all, visibleCaptures, activeTab, activeLabel, activeNbLabel, hiddenMailIds, actionedIds, readOnlyTab, page],
  )
  const readyRecordIds = useMemo(() => {
    const ids = new Set<string>()
    for (const p of proposals.data ?? []) {
      if (p.state === 'pending') {
        for (const item of p.items) ids.add(item.record_id)
      }
    }
    for (const r of byTabAndLabel) {
      const f = r.current.fields
      if (f.ai_suggestion || f.ml_suggestion || f.decision_model || f.rule_suggestion) {
        ids.add(r.id)
      }
    }
    return ids
  }, [proposals.data, byTabAndLabel])

  const workspaceFiltered = useMemo(
    () => (view === null ? byTabAndLabel : byTabAndLabel.filter((m) => tagsOf(m).includes(view))),
    [byTabAndLabel, view],
  )
  const readyVisibleCount = useMemo(
    () => workspaceFiltered.filter((m) => readyRecordIds.has(m.id)).length,
    [workspaceFiltered, readyRecordIds],
  )

  const shown = useMemo(() => {
    let list = workspaceFiltered
    if (!readOnlyTab && triageTab === 'ready') {
      list = list.filter((m) => readyRecordIds.has(m.id))
    }
    if (!readOnlyTab && triageTab === 'needs_you' && priorityFilter !== 'all') {
      list = list.filter((m) => priorityOfRecord(m) === priorityFilter)
    }
    return list
  }, [workspaceFiltered, readOnlyTab, triageTab, readyRecordIds, priorityFilter])
  const serverTotal = mail.data?.data.total_count
  const isUnfilteredPrimary =
    activeTab === 'primary'
    && !activeLabel
    && !activeNbLabel
    && view === null
    && triageTab === 'needs_you'
    && priorityFilter === 'all'
  // Major #4: Subtract ONLY actioned IDs still present in the current server response so we never double-subtract.
  const pendingActionedOnPage = slimItems.filter((m) => actionedIds.has(m.id)).length
  const totalCount = isUnfilteredPrimary && typeof serverTotal === 'number'
    ? Math.max(shown.length, serverTotal + visibleCaptures.length - pendingActionedOnPage)
    : shown.length
  const totalPages = Math.max(1, Math.ceil(totalCount / INBOX_PAGE_SIZE))
  const safePage = Math.max(1, page)
  const pageStart = (safePage - 1) * INBOX_PAGE_SIZE
  const pageItems = shown
  const hasNextPage = isCurrentPageResponse && Boolean(nextCursor)
  const current = shown.find((m) => m.id === selected) ?? null

  // CR #41: Count only selected mails that are visible in the current filter.
  const visibleCheckedMails = useMemo(
    () => shown.filter((m) => checkedIds.has(m.id) && !isCaptureRecord(m)),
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
    if (reauthPendingRef.current || phiIdsToLoad.length === 0 || typeof fetch !== 'function') return
    for (const id of phiIdsToLoad) {
      if (loadingPhiIdsRef.current.has(id)) continue
      const target = shown.find((m) => m.id === id)
      if (!target) continue
      const startEpoch = bodyEpochRef.current
      loadingPhiIdsRef.current.add(id)
      void namboxFetch(`/api/v1/patient/${encodeURIComponent(id)}/view`, {
        method: 'GET',
      }, { readOnly: true })
        .then(async (res) => {
          if (res.status === 401 && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
          }
          if (!res.ok || !mountedRef.current || bodyEpochRef.current !== startEpoch || reauthPendingRef.current) return
          const data = (await res.json()) as {
            ownerVisible?: { subject?: string; body?: string; sender?: string }
          }
          if (mountedRef.current && bodyEpochRef.current === startEpoch && !reauthPendingRef.current && data.ownerVisible) {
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
        setSyncNotice(null)
        setSyncError(err instanceof Error && err.message ? err.message : 'Action failed after undo window.')
      })
  }, [])

  const scheduleUndoableAction = useCallback((
    mailIds: string[],
    label: string,
    commit: () => Promise<{ succeededIds?: string[] } | void>,
    opts?: { onUndo?: () => void | Promise<void>; hideIds?: boolean },
  ) => {
    const previous = pendingUndoRef.current
    if (previous) {
      settleAndCommit(previous)
    }

    const shouldHide = opts?.hideIds !== false && mailIds.length > 0
    if (shouldHide) {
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
    }

    undoSeqRef.current += 1
    const undoId = `undo-${undoSeqRef.current}`
    const entry: PendingUndo = {
      id: undoId,
      mailIds: shouldHide ? mailIds : [],
      label,
      secondsLeft: 5,
      timerId: 0,
      tickId: 0,
      settled: false,
      commit,
      ...(opts?.onUndo ? { onUndo: opts.onUndo } : {}),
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
    setSyncNotice(null)
    if (active.mailIds.length > 0) {
      setHiddenMailIds((prev) => {
        const next = new Set(prev)
        for (const id of active.mailIds) next.delete(id)
        return next
      })
    }
    if (active.onUndo) {
      void Promise.resolve(active.onUndo()).catch((err) => {
        if (mountedRef.current) {
          setSyncError(err instanceof Error && err.message ? err.message : 'Could not undo recent action.')
        }
      })
    }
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

  // CR #48 + Re-review Major #2 + Major #7: Send erase_content: true ONLY for Ignore & Bin; guard Quick Captures to use editRecord.
  const handleIgnoreAndBin = useCallback((
    target: RecordView,
    opts?: { afterCommit?: () => Promise<void>; eraseContent?: boolean },
  ) => {
    const eraseContent = opts?.eraseContent ?? true
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const safe = resolveSafeDisplay(target, isPhi, ownerDecryptedViews[target.id])
    const title = safe.title
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    if (isCaptureRecord(target)) {
      const capKey = boundedKey('cap-bin', [target.id, target.current.content_hash], nonce)
      scheduleUndoableAction(
        [target.id],
        `Moved "${title}" to Bin`,
        async () => {
          await api.editRecord(
            target.id,
            target.current.id,
            target.current.content_hash,
            { set: { inbox_state: 'triaged' }, trashed: true },
            capKey,
          )
          if (mountedRef.current) setSyncNotice('Bin queued (approved)')
          captures.reload()
        },
      )
      return
    }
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
        if (mountedRef.current) setSyncNotice('Bin queued (approved)')
        mail.reload()
      },
    )
  }, [api, captures, mail, ownerDecryptedViews, patientOverrides, scheduleUndoableAction])

  const handleQuickArchive = useCallback((target: RecordView, afterCommit?: () => Promise<void>) => {
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const safe = resolveSafeDisplay(target, isPhi, ownerDecryptedViews[target.id])
    const title = safe.title
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    if (isCaptureRecord(target)) {
      const capKey = boundedKey('cap-archive', [target.id, target.current.content_hash], nonce)
      scheduleUndoableAction(
        [target.id],
        `Archived "${title}"`,
        async () => {
          await api.editRecord(
            target.id,
            target.current.id,
            target.current.content_hash,
            { set: { inbox_state: 'triaged' } },
            capKey,
          )
          if (mountedRef.current) setSyncNotice('Saved to MyBox')
          captures.reload()
        },
      )
      return
    }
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
        if (mountedRef.current) setSyncNotice('Archive queued (approved)')
        mail.reload()
      },
    )
  }, [api, captures, mail, ownerDecryptedViews, patientOverrides, scheduleUndoableAction])

  // R3-12: 1-click Spam quick action with 5s Undo toast (routed to §11 mail.trash with erase_content: true).
  const handleQuickSpam = useCallback((target: RecordView) => {
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const safe = resolveSafeDisplay(target, isPhi, ownerDecryptedViews[target.id])
    const title = safe.title
    submitNonceRef.current += 1
    const key = boundedKey('r3-spam', [target.id, target.current.content_hash], submitNonceRef.current)
    scheduleUndoableAction(
      [target.id],
      `Reported "${title}" as Spam (moved to Bin)`,
      async () => {
        await proposeAndApproveAction({
          actionType: 'mail.trash',
          params: { mail_id: target.id, erase_content: true },
          rationale: 'Owner 1-click Spam quick action (R3-12): move to Bin with zero body retained.',
          aboutRecordId: target.id,
          idempotencyKey: key,
        })
        if (mountedRef.current) setSyncNotice('Spam moved to Bin (approved)')
        mail.reload()
      },
    )
  }, [mail, ownerDecryptedViews, patientOverrides, scheduleUndoableAction])

  // R3-12: 1-click Mark Unread quick action with 5s Undo toast (keeps mail visible in Inbox).
  const handleQuickUnread = useCallback((target: RecordView) => {
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const safe = resolveSafeDisplay(target, isPhi, ownerDecryptedViews[target.id])
    const title = safe.title
    submitNonceRef.current += 1
    const key = boundedKey('r3-unread', [target.id, target.current.content_hash], submitNonceRef.current)
    scheduleUndoableAction(
      [target.id],
      `Marked "${title}" as Unread`,
      async () => {
        const created = await api.createActionProposal(
          'mail.mark_unread',
          { mail_id: target.id },
          'Owner 1-click Mark Unread quick action (R3-12).',
          target.id,
          key,
        )
        await api.approveAction(created.id, created.action_hash, `${key}-ok`)
        if (mountedRef.current) setSyncNotice('Marked Unread (approved)')
        mail.reload()
      },
      { hideIds: false },
    )
  }, [api, mail, ownerDecryptedViews, patientOverrides, scheduleUndoableAction])

  // R3-13: Approval-gated Unsubscribe action after 1-step tier confirmation popover.
  const handleQuickUnsubscribe = useCallback(async (target: RecordView, plan: UnsubscribePlanInfo) => {
    setSyncError(null)
    submitNonceRef.current += 1
    const key = boundedKey('r3-unsub', [target.id, plan.targetDomain, String(plan.tier)], submitNonceRef.current)
    const mailWorkspaces = tagsOf(target).map((w) => w.toLowerCase())
    const matchedIdentity = sendAsIdentities.find(
      (i) => i.workspace && mailWorkspaces.includes(i.workspace.toLowerCase()),
    )
    const verifiedFromAddress = matchedIdentity?.address ?? sendAsAddresses[0] ?? undefined
    try {
      await proposeAndApproveAction({
        actionType: 'mail.unsubscribe',
        params: {
          mail_id: target.id,
          target_domain: plan.targetDomain,
          create_mute_rule: true,
          ...(verifiedFromAddress ? { from_address: verifiedFromAddress } : {}),
        },
        rationale: `Owner confirmed Unsubscribe (${plan.tierLabel}) for ${plan.targetDomain}.`,
        aboutRecordId: target.id,
        idempotencyKey: key,
      })
      if (mountedRef.current) {
        if (plan.tier === 3 || (plan.tier === 2 && !verifiedFromAddress)) {
          setHiddenMailIds((prev) => new Set(prev).add(target.id))
        }
        setSyncNotice(`Unsubscribe approved (${plan.tierLabel} · ${plan.targetDomain}).`)
      }
      mail.reload()
    } catch (err) {
      if (mountedRef.current) {
        setSyncError(err instanceof Error && err.message ? err.message : 'Could not execute Unsubscribe.')
      }
    }
  }, [mail, sendAsAddresses, sendAsIdentities])

  // R3-12 & R3-15: Direct Snooze calling POST /api/v1/mail/:id/snooze immediately with 5s Undo (unsnoozeMail).
  const handleQuickSnooze = useCallback(async (
    target: RecordView,
    snoozedUntilIso: string,
    snoozeNote?: string,
  ) => {
    const isPhi = isMailPatientClassified(target, patientOverrides)
    const safe = resolveSafeDisplay(target, isPhi, ownerDecryptedViews[target.id])
    const title = safe.title
    setSyncError(null)
    try {
      await snoozeMail(target.id, snoozedUntilIso, snoozeNote)
      if (!mountedRef.current) return
      window.dispatchEvent(new CustomEvent('nambox:snoozed-updated'))
      scheduleUndoableAction(
        [target.id],
        `Snoozed "${title}" until ${formatLocalTime(snoozedUntilIso)}`,
        async () => {
          cache.invalidate('shell:snoozed-count')
          cache.invalidate('shell:bootstrap')
          await Promise.resolve(mail.reload())
          if (mountedRef.current) {
            setHiddenMailIds((prev) => {
              if (!prev.has(target.id)) return prev
              const next = new Set(prev)
              next.delete(target.id)
              return next
            })
          }
        },
        {
          onUndo: async () => {
            await unsnoozeMail(target.id)
            window.dispatchEvent(new CustomEvent('nambox:snoozed-updated'))
            if (mountedRef.current) {
              setSyncNotice(`Unsnoozed "${title}" — returned to Inbox.`)
            }
            mail.reload()
          },
        },
      )
    } catch (err) {
      if (mountedRef.current) {
        setSyncError(err instanceof Error && err.message ? err.message : 'Could not snooze mail.')
      }
    }
  }, [cache, mail, ownerDecryptedViews, patientOverrides, scheduleUndoableAction])

  // R3-17: Direct Calendar event save calling POST /api/v1/calendar/events, updating Sidebar badge, and returning created event for 1-click .ics toast.
  const handleQuickCalendar = useCallback(async (
    target: RecordView,
    input: CreateCalendarEventInput,
  ): Promise<CalendarEventItem> => {
    const isPhi = isMailPatientClassified(target, patientOverrides)
    setSyncError(null)
    const created = await createCalendarEvent({
      ...input,
      source_mail_id: target.id,
      ...(isPhi ? { is_phi: true } : {}),
    })
    cache.invalidate('shell:calendar-count')
    window.dispatchEvent(new CustomEvent('nambox:calendar-updated'))
    if (mountedRef.current) {
      setSyncNotice(`Saved calendar event "${created.title}".`)
    }
    return created
  }, [cache, patientOverrides])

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

    const advanceAfterAction = () => {
      // CodeRabbit Major #2: Never clobber selection or close drawer if user already switched to another email.
      if (selectedIdRef.current !== target.id) return
      if (isCompactViewport) {
        setMobileDrawerOpen(false)
        setExpandedId(null)
      }
      // Qodo #5: Prefer the next visible item on the current page; if crossing pages, sync page state.
      const pageIdx = pageItems.findIndex((m) => m.id === target.id)
      const nextOnPage = pageIdx >= 0 ? (pageItems[pageIdx + 1] ?? pageItems[pageIdx - 1] ?? null) : null
      let next = nextOnPage
      if (!next) {
        const shownIdx = shown.findIndex((m) => m.id === target.id)
        const fallbackNext = shownIdx >= 0 ? (shown[shownIdx + 1] ?? shown[shownIdx - 1] ?? null) : null
        next = fallbackNext
        if (next) {
          const remaining = shown.filter((m) => m.id !== target.id)
          const nextRemainingIdx = remaining.findIndex((m) => m.id === next!.id)
          if (nextRemainingIdx >= 0) {
            setPage(Math.floor(nextRemainingIdx / INBOX_PAGE_SIZE) + 1)
          }
        }
      }
      setSelected(next?.id ?? null)
      if (!isCompactViewport) {
        setExpandedId(next?.id ?? null)
      }
    }

    // Quick Capture records live in Inbox alongside emails and triage via canonical editRecord.
    if (isCaptureRecord(target)) {
      const movingToBin = draft.retention === 'ignore' || draft.disposition === 'bin'
      setActionedIds((prev) => new Set(prev).add(target.id))
      notifyWrite()
      setTriagedCaptureIds((prev) => new Set(prev).add(target.id))
      advanceAfterAction()
      try {
        const nextFields: Record<string, unknown> = { inbox_state: 'triaged' }
        if (draft.workspaces.length > 0) {
          nextFields.workspace_tags = draft.workspaces
          // CodeRabbit Minor #7: Also write canonical `workspaces` field matching server/src/capture/service.ts.
          nextFields.workspaces = draft.workspaces
        }
        if (Array.isArray(draft.nbLabels) && draft.nbLabels.length > 0) {
          nextFields.nb_labels = Array.from(new Set(draft.nbLabels.map((l) => l.trim()).filter(Boolean)))
        }
        const remark = draft.internalRemark.trim()
        const bodyPatch = remark
          ? { body: { op: 'replace' as const, text: target.current.body ? `${target.current.body}\n\n[Remark] ${remark}` : `[Remark] ${remark}` } }
          : {}
        await api.editRecord(
          target.id,
          target.current.id,
          target.current.content_hash,
          {
            set: nextFields,
            ...bodyPatch,
            ...(movingToBin ? { trashed: true } : {}),
          },
          boundedKey('cap-commit', [target.id, target.current.id, movingToBin ? 'bin' : 'mybox'], nonce),
        )
        setSyncNotice(movingToBin ? 'Moved to Bin' : 'Saved to MyBox')
        captures.reload()
      } catch (err) {
        setActionedIds((prev) => {
          const next = new Set(prev)
          next.delete(target.id)
          return next
        })
        setTriagedCaptureIds((prev) => {
          const next = new Set(prev)
          next.delete(target.id)
          return next
        })
        setSyncError(err instanceof Error && err.message ? err.message : 'Could not save Quick Capture.')
      }
      return
    }

    const isPhi = isMailPatientClassified(target, patientOverrides)
    const isMaskedTarget = isHeldRecord(target) || (isPhi && !ownerDecryptedViews[target.id])
    const retryStep = opts?.retryStep ?? null
    const startFrom = retryStep?.stepKey ?? null
    let skipping = startFrom !== null
    let queuedOutbox = false
    let wroteServer = false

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
    // Critical #1: Never run pdf.file on held or un-decrypted PHI records.
    // Qodo #2 & #3: Only submit PDFs to pdf.file, and apply shared FilingPicker filename only for single-PDF emails.
    if (draft.retention !== 'ignore' && draft.includeAttachment !== false && !isMaskedTarget) {
      const attachments = extractAttachments(target)
      const savedPdfs = attachments.filter((att) => {
        if (att.quarantined || !att.isPdf) return false
        const act = draft.attachmentActions[att.id]
        return act === 'save' || act === 'save_summary' || act === 'rename'
      })
      if (savedPdfs.length > 0 && draft.filingValid === false) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'pdf-validation',
          label: 'Filing destination',
          error: draft.filingError || 'Invalid filing destination — fix Step 2 before approving.',
          idempotencyKey: keyForStep('pdf-validation', 'gb4-pdf-val', [target.id, draft.filingFolder]),
          draft,
          retryableWithSameKey: false,
        })
        return
      }
      const useSharedFilingName = savedPdfs.length === 1
      for (const att of savedPdfs) {
        const action = draft.attachmentActions[att.id]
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
        // CR #50 + Major #2 + Qodo #3 + CodeRabbit Minor #8:
        // password_protected=true MUST send null; for multi-PDF, keep password_protected per-attachment.
        const passwordProtected = Boolean(att.passwordProtected || (useSharedFilingName && draft.filingPasswordProtected))
        const resolvedName = passwordProtected
          ? null
          : (action === 'rename' ? draft.attachmentRenames[att.id]?.trim() : '')
            || (useSharedFilingName ? (draft.filingFileName?.trim() || '') : '')
            || att.name
        const effectiveFolder = draft.separateLocalPath && draft.filingTarget === 'mac' && draft.localFilingFolder?.trim()
          ? draft.localFilingFolder.trim()
          : draft.filingFolder
        const fileKey = keyForStep(stepKey, 'gb4-pdf', [target.id, att.sha256, effectiveFolder, draft.filingTarget, resolvedName ?? 'enc'])
        try {
          const created = await api.createActionProposal(
            'pdf.file',
            {
              mail_id: target.id,
              attachment_name: att.name,
              attachment_hash: att.sha256,
              folder: effectiveFolder,
              naming: 'iso_date_content',
              file_name: resolvedName,
              password_protected: passwordProtected,
              target: draft.filingTarget,
              workspace: draft.filingWorkspace || draft.workspaces[0] || tagOptions[0]?.key || 'Personal',
              ...(draft.filingFyFolder ? { fy_folder: draft.filingFyFolder } : {}),
              ...(draft.filingCategory ? { category: draft.filingCategory } : {}),
              ...(draft.filingPermanent !== undefined ? { permanent: draft.filingPermanent } : {}),
            },
            `File attachment ${att.name} to ${draft.filingFolder}`,
            target.id,
            fileKey,
          )
          await api.approveAction(created.id, created.action_hash, `${fileKey}-ok`)
          queuedOutbox = true
          wroteServer = true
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
      && draft.includeCategorisation !== false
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
    if (draft.retention !== 'ignore' && draft.includeCategorisation !== false) {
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

    // Step 4 / NB Labels & Internal Remark: save against current version & report failure; refuse plaintext writes on PHI (CR #34, CR #52)
    const existingNbLabels = Array.isArray(target.current.fields.nb_labels)
      ? (target.current.fields.nb_labels as unknown[])
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
      : []
    const nextNbLabels = Array.isArray(draft.nbLabels)
      ? Array.from(new Set(draft.nbLabels.map((l) => l.trim()).filter(Boolean)))
      : []
    const nbLabelsChanged =
      draft.retention !== 'ignore'
      && draft.includeCategorisation !== false
      && !isPhi
      && (existingNbLabels.length !== nextNbLabels.length
        || existingNbLabels.some((lbl, idx) => lbl !== nextNbLabels[idx]))

    const runNbLabels = shouldRun('nb-labels')
    if (runNbLabels && nbLabelsChanged) {
      const nbLblKey = keyForStep('nb-labels', 'gb4-nblbl', [target.id, activeContentHash, nextNbLabels.join(',')])
      try {
        const nextVer = await api.editRecord(
          target.id,
          activeVersionId,
          activeContentHash,
          { set: { nb_labels: nextNbLabels } },
          nbLblKey,
        )
        activeVersionId = nextVer.id
        activeContentHash = nextVer.content_hash
        wroteServer = true
      } catch (err) {
        setFailedStep({
          mailId: target.id,
          stepKey: 'nb-labels',
          label: 'Save NB Labels',
          error: err instanceof Error ? err.message : 'Failed to save NB labels',
          idempotencyKey: nbLblKey,
          draft,
          retryableWithSameKey: !(err instanceof ApiError),
        })
        return
      }
    }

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
        wroteServer = true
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
      && draft.includeFollowUp !== false
      && draft.replySendMode !== 'leave_it'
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
      const fallbackRecipient = rawSender.match(/<([^>]+)>/)?.[1]?.trim() ?? rawSender.trim()
      const recipientEmail = (draft.replyTo?.trim() || fallbackRecipient)
      const subjectTitle = decrypted?.subject || text(target.current.fields.title) || '(no subject)'
      try {
        const identities = await fetchVerifiedSendAs()
        const primaryWs = (draft.workspaces[0] ?? '').toLowerCase()
        const requestedFrom = draft.replyFrom?.trim().toLowerCase()
        const matched = (requestedFrom
          ? identities.find((id) => id.verified && id.address.toLowerCase() === requestedFrom)
          : undefined)
          ?? identities.find((id) => id.verified && id.workspace.toLowerCase() === primaryWs)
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
        const stagedAttachments = draft.replyAttachments && draft.replyAttachments.length > 0
          ? draft.replyAttachments.map((a) => ({
            id: a.id,
            filename: a.filename,
            sha256: a.sha256 ?? '',
            size_bytes: a.size_bytes,
            mime: a.mime,
          }))
          : undefined
        if (draft.replySendMode === 'send') {
          await api.createActionProposal(
            'mail.reply',
            {
              mail_id: target.id,
              from_address: fromAddress,
              to: [recipientEmail],
              subject: `Re: ${subjectTitle}`,
              body: draft.replyText.trim(),
              ...(stagedAttachments ? { attachments: stagedAttachments } : {}),
            },
            'Send approval-gated reply from Proposal Command Center (queued for Outbox approval).',
            target.id,
            draftKey,
          )
        } else {
          await api.createActionProposal(
            'mail.save_draft',
            {
              mail_id: target.id,
              from_address: fromAddress,
              to: [recipientEmail],
              subject: `Re: ${subjectTitle}`,
              body: draft.replyText.trim(),
              ...(stagedAttachments ? { attachments: stagedAttachments } : {}),
            },
            'Save approval-gated reply draft from Proposal Command Center.',
            target.id,
            draftKey,
          )
        }
        queuedOutbox = true
        wroteServer = true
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
    const senderAddr = isMaskedTarget
      ? ''
      : (ownerDecryptedViews[target.id]?.sender || text(target.current.fields.sender))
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

    const isPhiTarget = isMailPatientClassified(target, patientOverrides) || isMaskedTarget
    const fireMlTrainApproved = () => {
      if (isPhiTarget || isCaptureRecord(target)) return
      void trainMlApproved({
        record_id: target.id,
        ...(draft.workspaces[0] ? { workspace: draft.workspaces[0] } : {}),
        workspaces: draft.workspaces,
        disposition: effectiveDisposition,
        tags: draft.tags,
      }).catch(() => {
        // Non-blocking ML feedback; never disrupts approval UX.
      })

      // R3-22 (D19): Self-Improving TypeScript Template Parser learns from non-PHI owner approvals
      // and tracks overrides whenever the owner edits a parser_template suggestion.
      const fields = target.current.fields
      const subjectText = text(fields.title) || text(fields.subject)
      const bodyPreview = target.current.body.slice(0, 600)
      void learnParserTemplate(
        {
          mail_id: target.id,
          ...(senderAddr ? { sender: senderAddr } : {}),
          ...(subjectText ? { subject: subjectText } : {}),
          ...(bodyPreview ? { body_preview: bodyPreview } : {}),
          ...(draft.workspaces[0] ? { workspace: draft.workspaces[0] } : {}),
          workspaces: draft.workspaces,
          disposition: effectiveDisposition,
          retention: draft.retention,
          tags: draft.tags,
          ...(draft.nbLabels && draft.nbLabels.length > 0 ? { nb_labels: draft.nbLabels } : {}),
          ...(draft.filingFolder.trim() ? { filing_folder: draft.filingFolder.trim() } : {}),
          is_phi: false,
        },
        { silent401: true },
      ).catch(() => {
        // Non-blocking template parser feedback; never disrupts approval UX.
      })

      const rawTplSuggestion = (fields.parser_template_suggestion && typeof fields.parser_template_suggestion === 'object'
        ? (fields.parser_template_suggestion as Record<string, unknown>)
        : fields.ai_proposal && typeof fields.ai_proposal === 'object'
          ? (fields.ai_proposal as Record<string, unknown>)
          : null)
      const templateId = (typeof fields.parser_template_id === 'string' && fields.parser_template_id.trim())
        || (rawTplSuggestion && typeof rawTplSuggestion.parser_template_id === 'string' && rawTplSuggestion.parser_template_id.trim())
        || (rawTplSuggestion && typeof rawTplSuggestion.template_id === 'string' && rawTplSuggestion.template_id.trim())
        || ''
      if (templateId) {
        const suggestedWs = rawTplSuggestion && typeof rawTplSuggestion.workspace === 'string'
          ? rawTplSuggestion.workspace.trim()
          : ''
        const suggestedDisp = rawTplSuggestion && typeof rawTplSuggestion.disposition === 'string'
          ? rawTplSuggestion.disposition.trim().toLowerCase()
          : ''
        const approvedWs = (draft.workspaces[0] ?? '').trim()
        const wsOverridden = Boolean(suggestedWs && approvedWs && suggestedWs.toLowerCase() !== approvedWs.toLowerCase())
        const dispOverridden = Boolean(suggestedDisp && suggestedDisp !== effectiveDisposition)
        if (wsOverridden || dispOverridden) {
          void recordParserTemplateOverride(templateId, { silent401: true }).catch(() => {
            // Non-blocking drift tracking; never disrupts approval UX.
          })
        }
      }
    }

    const learnAfter = async () => {
      if (draft.learnRule && senderAddr) {
        await upsertLearnedRule(senderAddr, draft.workspaces, ruleActionMap[effectiveDisposition], nonce)
      }
      fireMlTrainApproved()
    }

    if (effectiveDisposition === 'bin') {
      // Major #3: Do NOT claim "Moved to Bin" before approveAction resolves; Undo toast covers the 5s window.
      handleIgnoreAndBin(target, {
        afterCommit: learnAfter,
        eraseContent: draft.retention === 'ignore',
      })
      advanceAfterAction()
    } else if (effectiveDisposition === 'archive') {
      // Major #3: Do NOT claim "Moved to Archive" before approveAction resolves; Undo toast covers the 5s window.
      handleQuickArchive(target, learnAfter)
      advanceAfterAction()
    } else {
      // Major #3: Await learnAfter() before advancing selection or claiming success; keep mail selected on failure.
      if (draft.learnRule && senderAddr) {
        try {
          await upsertLearnedRule(senderAddr, draft.workspaces, ruleActionMap[effectiveDisposition], nonce)
          wroteServer = true
        } catch (err) {
          setSyncError(err instanceof Error ? err.message : 'Failed to save learned rule.')
          return
        }
      }
      fireMlTrainApproved()
      const didTriageAction = queuedOutbox || wroteServer || tagsChanged || Boolean(draft.internalRemark.trim())
      if (didTriageAction) {
        setActionedIds((prev) => new Set(prev).add(target.id))
        advanceAfterAction()
        setSyncNotice(queuedOutbox ? 'Queued in Outbox' : 'Saved to MyBox')
      } else {
        setSyncNotice('Kept in Inbox')
      }
    }
  }, [api, captures, handleIgnoreAndBin, handleQuickArchive, isCompactViewport, ownerDecryptedViews, pageItems, patientOverrides, shown, tagOptions, upsertLearnedRule])

  const handleCommitPipeline = useCallback(
    (target: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) =>
      runCommitPipeline(target, draft, opts),
    [runCommitPipeline],
  )

  // CR #53 + Qodo #19: Retry ONLY the failed step on the exact mail & draft that failed.
  const handleRetryFailedStep = useCallback(async (step: PartialFailureStep) => {
    const target = all.find((m) => m.id === step.mailId)
    if (!target) {
      setFailedStep(null)
      return
    }
    await runCommitPipeline(target, step.draft, { retryStep: step })
  }, [all, runCommitPipeline])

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
      const startEpoch = bodyEpochRef.current
      const res = await namboxFetch(`/api/v1/patient/${encodeURIComponent(target.id)}/toggle`, {
        method: 'POST',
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
        if (!mountedRef.current || bodyEpochRef.current !== startEpoch || reauthPendingRef.current) {
          return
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
      if (mountedRef.current) {
        setSyncError('Could not update Patient / Classified status.')
      }
    } catch {
      if (mountedRef.current) {
        setSyncError('Could not update Patient / Classified status.')
      }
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
      if (triageTab === 'bulk_cleanup') return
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
  }, [current, handleIgnoreAndBin, handleQuickArchive, readOnlyTab, selected, shown, triageTab])

  // Drag-resizable splitter handler with mouse + pointer + keyboard support & localStorage persistence (R12, V2-02)
  const adjustPanelWidth = useCallback((delta: number) => {
    const next = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(panelWidthRef.current + delta)))
    setPanelWidth(next)
    panelWidthRef.current = next
    try {
      window.localStorage?.setItem(RIGHT_PANEL_WIDTH_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }, [])

  function startSplitterDrag(startEvent: React.MouseEvent<HTMLDivElement> | React.PointerEvent<HTMLDivElement>) {
    startEvent.preventDefault()
    splitterCleanupRef.current?.()
    const startX = startEvent.clientX
    const startWidth = panelWidthRef.current
    function onMove(moveEvent: MouseEvent | PointerEvent) {
      const delta = startX - moveEvent.clientX
      const next = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(startWidth + delta)))
      setPanelWidth(next)
      panelWidthRef.current = next
    }
    function cleanupDrag() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', cleanupDrag)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', cleanupDrag)
      window.removeEventListener('pointercancel', cleanupDrag)
      try {
        window.localStorage?.setItem(RIGHT_PANEL_WIDTH_KEY, String(panelWidthRef.current))
      } catch {
        // ignore storage errors
      }
      if (splitterCleanupRef.current === cleanupDrag) {
        splitterCleanupRef.current = null
      }
    }
    splitterCleanupRef.current = cleanupDrag
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', cleanupDrag)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', cleanupDrag)
    window.addEventListener('pointercancel', cleanupDrag)
  }

  // CR #40 + Qodo #20: Strict single-workspace match for Apply to N similar.
  const similarForCurrent: SimilarMailRef[] = useMemo(() => {
    if (!current || isCaptureRecord(current)) return []
    const currentSender = text(current.current.fields.sender).toLowerCase()
    if (!currentSender) return []
    const currentTags = tagsOf(current)
    if (currentTags.length > 1) return []
    const currentWs = currentTags[0] ?? ''
    return shown
      .filter((m) => {
        if (m.id === current.id || isCaptureRecord(m)) return false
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

  const currentSuggestions = useMemo(
    () => (current ? (proposals.data ?? []).filter((p) => p.items.some((i) => i.record_id === current.id)) : []),
    [current, proposals.data],
  )

  const currentSafeDisplay = useMemo(
    () => (current
      ? resolveSafeDisplay(
          current,
          isMailPatientClassified(current, patientOverrides),
          ownerDecryptedViews[current.id],
        )
      : null),
    [current, patientOverrides, ownerDecryptedViews],
  )

  const currentEngineProposals = useMemo(
    () => (current
      ? buildEngineProposalsForRecord(
          current,
          currentSuggestions,
          rulesData.data ?? [],
          Boolean(currentSafeDisplay?.masked),
        )
      : []),
    [current, currentSuggestions, rulesData.data, currentSafeDisplay],
  )

  const openBudgetQuestions = budgets?.questions ?? []
  const pageEnd = Math.min(pageStart + pageItems.length, totalCount)

  // R24/R25: Persist custom highlighted Codebook term to server SecretStore
  async function handleAddCustomCodebookTerm(term: string, token: string): Promise<void> {
    const entry: CustomCodebookTerm = { term, token }
    try {
      const updated = await addCustomCodebookTerm(entry)
      if (mountedRef.current) {
        setCustomCodebookTerms(updated)
        setSyncError(null)
        setSyncNotice(`Added Codebook redaction ${entry.token}.`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save Codebook term.'
      if (mountedRef.current) {
        setSyncError(`Could not save Codebook redaction on server: ${msg}`)
      }
      // CR #5066709948: Propagate failure so ProposalCommandCenter never masks preview locally when server rejected it.
      throw err
    }
  }

  async function handleDeleteCustomCodebookTerm(idOrToken: string): Promise<void> {
    try {
      const updated = await deleteCustomCodebookTerm(idOrToken)
      if (mountedRef.current) {
        setCustomCodebookTerms(updated)
        setSyncError(null)
        setSyncNotice(`Removed Codebook redaction ${idOrToken}.`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove Codebook term.'
      if (mountedRef.current) {
        setSyncError(`Could not remove Codebook redaction: ${msg}`)
      }
      throw err
    }
  }

  // R3-03 + Qodo #4/#5: Patch only fields.ai_suggestion (never committed record fields like kept_summary/draft_reply)
  // and track baseSeq/baseVersionId so newer server versions always supersede local AI patches.
  function patchSingleRecordInCache(
    targetMail: RecordView,
    aiSuggestionPatch: Record<string, unknown>,
    versionMeta?: { versionId?: string; contentHash?: string },
  ) {
    const recordId = targetMail.id
    const baseSeq = targetMail.current.seq
    const baseVersionId = targetMail.current.id
    setLocalRecordPatches((prev) => {
      const existing = prev[recordId]
      const sameBase = Boolean(
        existing
        && (
          (existing.baseVersionId === baseVersionId && existing.baseSeq === baseSeq)
          || (existing.versionId !== undefined && existing.versionId === baseVersionId)
        ),
      )
      return {
        ...prev,
        [recordId]: {
          baseSeq: sameBase && existing ? existing.baseSeq : baseSeq,
          baseVersionId: sameBase && existing ? existing.baseVersionId : baseVersionId,
          aiSuggestionPatch: { ...(sameBase && existing ? existing.aiSuggestionPatch : {}), ...aiSuggestionPatch },
          ...(versionMeta?.versionId
            ? { versionId: versionMeta.versionId }
            : sameBase && existing?.versionId
              ? { versionId: existing.versionId }
              : {}),
          ...(versionMeta?.contentHash
            ? { contentHash: versionMeta.contentHash }
            : sameBase && existing?.contentHash
              ? { contentHash: existing.contentHash }
              : {}),
        },
      }
    })
    const cached = cache.get<{ requestedCursor: string | null; data: { items: SlimRecordItem[]; next_cursor: string | null; total_count?: number } }>(mailCacheKey)
    if (cached) {
      const updatedItems = cached.value.data.items.map((item) => {
        if (item.id !== recordId) return item
        if (item.seq > baseSeq || (item.current_version_id !== baseVersionId && item.current_version_id !== versionMeta?.versionId)) {
          return item
        }
        const existingAi = parseSuggestionObject(item.fields.ai_suggestion)
        return {
          ...item,
          ...(versionMeta?.versionId ? { current_version_id: versionMeta.versionId } : {}),
          ...(versionMeta?.contentHash ? { content_hash: versionMeta.contentHash } : {}),
          fields: {
            ...item.fields,
            ai_suggestion: { ...existingAi, ...aiSuggestionPatch },
          },
        }
      })
      cache.set(mailCacheKey, {
        ...cached.value,
        data: { ...cached.value.data, items: updatedItems },
      })
    }
  }

  // R24/R25/R3-06/R3-08/R3-16: Real-time draft-only Ask AI to revise (supports edited_prompt, force, & include_rolling_context)
  async function handleReviseDraftWithAi(
    targetMail: RecordView,
    draft: ProposalDraftState,
    instruction: string,
    opts?: { edited_prompt?: string; force?: boolean; include_rolling_context?: boolean },
  ): Promise<Partial<ProposalDraftState> & Record<string, unknown>> {
    const startEpoch = bodyEpochRef.current
    const res = await reviseDraftWithLiveAi({
      record_id: targetMail.id,
      instruction,
      current_draft: draft as unknown as Record<string, unknown>,
      ...(opts?.edited_prompt ? { edited_prompt: opts.edited_prompt } : {}),
      ...(opts?.force ? { force: true } : {}),
      ...(opts?.include_rolling_context !== undefined ? { include_rolling_context: opts.include_rolling_context } : {}),
    })
    if (!mountedRef.current || bodyEpochRef.current !== startEpoch) {
      return {}
    }
    const mergedPatch: Record<string, unknown> = {
      ...(res.patch ?? {}),
      ...(res.plan_sentence ? { plan_sentence: res.plan_sentence } : {}),
      ...(res.proposed_new_taxonomy ? { proposed_new_taxonomy: res.proposed_new_taxonomy } : {}),
      ...(res.decode_mismatch !== undefined ? { decode_mismatch: res.decode_mismatch } : {}),
      ...(res.assistant_note ? { assistant_note: res.assistant_note } : {}),
    }
    patchSingleRecordInCache(
      targetMail,
      {
        ...mergedPatch,
        redacted_prompt: res.redacted_prompt,
        raw_response: res.raw_response,
        ...(Array.isArray(res.context_layers_used)
          ? { context_layers_used: res.context_layers_used }
          : Array.isArray(res.rolling_context_layers)
            ? { context_layers_used: res.rolling_context_layers, rolling_context_layers: res.rolling_context_layers }
            : {}),
      },
      {
        ...(res.record_version_id ? { versionId: res.record_version_id } : {}),
        ...(res.record_content_hash ? { contentHash: res.record_content_hash } : {}),
      },
    )
    setSyncNotice(`Draft revised (${res.provider}).`)
    return mergedPatch as Partial<ProposalDraftState> & Record<string, unknown>
  }

  // R24/R26: Real-time Re-summarize (prefers optional fast paraphraser provider)
  async function handleResummarize(targetMail: RecordView, draft: ProposalDraftState): Promise<string> {
    const startEpoch = bodyEpochRef.current
    const res = await resummarizeWithLiveAi({
      record_id: targetMail.id,
      retention: draft.retention,
    })
    if (!mountedRef.current || bodyEpochRef.current !== startEpoch) {
      return ''
    }
    patchSingleRecordInCache(
      targetMail,
      {
        summary: res.summary,
        redacted_prompt: res.redacted_prompt,
        raw_response: res.raw_response,
      },
      {
        ...(res.record_version_id ? { versionId: res.record_version_id } : {}),
        ...(res.record_content_hash ? { contentHash: res.record_content_hash } : {}),
      },
    )
    setSyncNotice(`Summary refreshed (${res.provider}).`)
    return res.summary
  }

  // R24/R3-08: Real-time Re-draft reply (supports quick reply intents + inline prompt + decode_mismatch)
  async function handleRedraft(
    targetMail: RecordView,
    draft: ProposalDraftState,
    opts?: { intent?: QuickReplyIntent; instruction?: string },
  ): Promise<{ reply_text: string; decode_mismatch?: boolean; assistant_note?: string }> {
    const startEpoch = bodyEpochRef.current
    const res = await redraftWithLiveAi({
      record_id: targetMail.id,
      current_reply: draft.replyText,
      ...(opts?.intent ? { intent: opts.intent } : {}),
      ...(opts?.instruction ? { instruction: opts.instruction } : {}),
    })
    if (!mountedRef.current || bodyEpochRef.current !== startEpoch) {
      return { reply_text: '' }
    }
    patchSingleRecordInCache(
      targetMail,
      {
        draft_reply: res.reply_text,
        reply_draft: res.reply_text,
        ...(res.decode_mismatch !== undefined ? { decode_mismatch: res.decode_mismatch } : {}),
        redacted_prompt: res.redacted_prompt,
        raw_response: res.raw_response,
      },
      {
        ...(res.record_version_id ? { versionId: res.record_version_id } : {}),
        ...(res.record_content_hash ? { contentHash: res.record_content_hash } : {}),
      },
    )
    setSyncNotice(`Reply re-drafted (${res.provider}).`)
    return {
      reply_text: res.reply_text,
      ...(res.decode_mismatch !== undefined ? { decode_mismatch: res.decode_mismatch } : {}),
      ...(res.assistant_note ? { assistant_note: res.assistant_note } : {}),
    }
  }

  // Keep mailReloadRef bound to the latest mail.reload for async batch completion.
  mailReloadRef.current = () => {
    void Promise.resolve(mail.reload())
  }

  // R3-11 (Critical #3): Listen for strictly content-free proposals.progress SSE events from ApiContext
  // and fetch live progress from GET /api/v1/proposals/unscored-count (with 3s fallback poll while running).
  useEffect(() => {
    const onProgress = (rawEv: Event) => {
      const detail = (rawEv as CustomEvent<LiveEvent>).detail
      if (!detail || !mountedRef.current) return
      const hasInlinePayload =
        typeof detail.done === 'number'
        || typeof detail.processed === 'number'
        || typeof detail.status === 'string'
        || detail.budget_paused === true

      // Content-free SSE event ({ type: 'proposals.progress', at }): fetch live state from /proposals/unscored-count
      if (!hasInlinePayload) {
        refreshUnscoredCount()
        return
      }

      const done = typeof detail.done === 'number'
        ? detail.done
        : typeof detail.processed === 'number'
          ? detail.processed
          : 0
      const total = typeof detail.total === 'number' ? detail.total : 0
      const jobId = detail.job_id ?? 'active'

      if (detail.budget_paused === true || detail.status === 'budget_paused') {
        setBatchProgress(null)
        setRunningProposals(false)
        setSyncNotice('AI scoring paused — budget limit reached. Review Budgets in Settings.')
        refreshUnscoredCount()
        return
      }
      if (detail.status === 'failed') {
        setBatchProgress(null)
        setRunningProposals(false)
        setSyncError('Background proposal scoring stopped with an error.')
        refreshUnscoredCount()
        return
      }
      if (detail.status === 'done' || detail.status === 'completed' || (total > 0 && done >= total)) {
        setBatchProgress(null)
        setRunningProposals(false)
        void Promise.resolve(mail.reload())
        refreshUnscoredCount()
        const skippedText = typeof detail.skipped_phi === 'number' && detail.skipped_phi > 0
          ? `; skipped ${detail.skipped_phi} Patient / Classified`
          : ''
        setSyncNotice(`Scored ${done} mail(s) across engines${skippedText}.`)
        return
      }
      setRunningProposals(true)
      setBatchProgress({ jobId, done, total: total > 0 ? total : Math.max(done, 25) })
    }
    window.addEventListener('nambox:proposals-progress', onProgress)
    return () => {
      window.removeEventListener('nambox:proposals-progress', onProgress)
    }
  }, [mail, refreshUnscoredCount])

  useEffect(() => {
    if (!runningProposals) return
    const timer = window.setInterval(() => {
      refreshUnscoredCount()
    }, 3000)
    return () => {
      window.clearInterval(timer)
    }
  }, [runningProposals, refreshUnscoredCount])

  // R23/R25/R3-11: On-demand async 10–25 Proposal & Study batch runner prioritizing currently selected + visible page-1 mail
  async function handleRunProposalsNow(): Promise<void> {
    if (runningProposals) return
    setRunningProposals(true)
    setSyncError(null)
    let keepRunningAsync = false
    try {
      const isAlreadyScored = (rec: RecordView) => {
        const f = rec.current.fields ?? {}
        return Boolean(f.ai_suggestion && f.ml_suggestion && f.rule_suggestion)
      }
      const visibleMailIds: string[] = []
      if (
        current
        && !isCaptureRecord(current)
        && !isMailPatientClassified(current, patientOverrides)
        && !isAlreadyScored(current)
      ) {
        visibleMailIds.push(current.id)
      }
      for (const m of pageItems) {
        if (visibleMailIds.length >= 25) break
        if (isCaptureRecord(m) || isMailPatientClassified(m, patientOverrides) || isAlreadyScored(m)) continue
        if (!visibleMailIds.includes(m.id)) visibleMailIds.push(m.id)
      }
      const res = await runProposalsNow(
        visibleMailIds.length > 0
          ? { record_ids: visibleMailIds, limit: Math.min(25, visibleMailIds.length), async: true }
          : { limit: 25, async: true },
      )
      if (!mountedRef.current) return
      if (res.budget_paused === true || res.status === 'budget_paused') {
        setBatchProgress(null)
        setSyncNotice('AI scoring paused — budget limit reached. Review Budgets in Settings.')
        refreshUnscoredCount()
        return
      }
      if (res.accepted === true) {
        keepRunningAsync = true
        const total = res.total ?? res.queued ?? (visibleMailIds.length || 25)
        setBatchProgress({ jobId: res.job_id ?? 'active', done: 0, total })
        setSyncNotice(`Scoring ${total} mail(s) in the background…`)
        return
      }
      await Promise.resolve(mail.reload())
      refreshUnscoredCount()
      if (mountedRef.current) {
        const skippedText = res.skipped_phi > 0
          ? `; skipped ${res.skipped_phi} Patient / Classified`
          : ''
        const failedCount = res.failed_ids?.length ?? 0
        if (failedCount > 0) {
          setSyncError(`${failedCount} mail(s) could not be scored; check AI provider settings or retry.`)
        }
        setSyncNotice(`Scored ${res.processed} mail(s) across 3 engines${skippedText}.`)
      }
    } catch (err) {
      if (!mountedRef.current) return
      if (err instanceof AiApiError && (err.status === 409 || err.code === 'batch_already_running')) {
        keepRunningAsync = true
        setSyncNotice('A proposal scoring batch is already running — waiting for progress…')
        return
      }
      if (err instanceof AiApiError && err.code === 'budget_paused') {
        setSyncNotice('AI scoring paused — budget limit reached. Review Budgets in Settings.')
        return
      }
      setSyncError(err instanceof Error ? err.message : 'Could not run proposals.')
    } finally {
      if (mountedRef.current && !keepRunningAsync) setRunningProposals(false)
    }
  }

  function switchMailTab(nextTab: GmailTabKey) {
    if (onSelectTab) {
      onSelectTab(nextTab)
      return
    }
    const next = new URLSearchParams(search)
    if (nextTab === 'primary') next.delete('tab')
    else next.set('tab', nextTab)
    const qs = next.toString()
    navigate(qs ? `/inbox?${qs}` : '/inbox')
  }

  function clearActiveLabel() {
    if (onSelectLabel) {
      onSelectLabel(null)
      return
    }
    const next = new URLSearchParams(search)
    next.delete('email_label')
    next.delete('label')
    const qs = next.toString()
    navigate(qs ? `/inbox?${qs}` : '/inbox')
  }

  function clearActiveNbLabel() {
    if (onSelectNbLabel) {
      onSelectNbLabel(null)
      return
    }
    const next = new URLSearchParams(search)
    next.delete('nb_label')
    const qs = next.toString()
    navigate(qs ? `/inbox?${qs}` : '/inbox')
  }

  const activeNbLabelDisplay = activeNbLabel
    ? (availableNbLabels.find(
      (l) => l.key.toLowerCase() === activeNbLabel.toLowerCase() || l.label.toLowerCase() === activeNbLabel.toLowerCase(),
    )?.label ?? activeNbLabel)
    : null

  return (
    <div
      className={css.inboxRoot}
      role="tabpanel"
      id="nambox-inbox-tabpanel"
      aria-labelledby={`nambox-mail-tab-${activeTab}`}
    >
      {syncNotice ? <p role="status" className={css.note} data-testid="inbox-action-status">{syncNotice}</p> : null}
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

      {captures.error ? (
        <div className={css.banners}>
          <div className={css.banner} role="alert" data-testid="inbox-captures-error">
            <span>
              Could not load Quick Captures:{' '}
              {captures.error instanceof Error ? captures.error.message : 'Unexpected error'}
            </span>
            <button
              type="button"
              className={css.button}
              style={{ marginTop: 0 }}
              onClick={() => captures.reload()}
            >
              Retry
            </button>
          </div>
        </div>
      ) : null}

      <div className={css.layout}>
        <div className={css.listCol}>
          {/* Clean Mockup-Matched Middle Column Header: Inbox (N) + Single Underline Tab Bar + Priority Filter */}
          <div className={css.inboxTopHeader}>
            <div className={css.inboxHeadingRow}>
              <h1 className={css.inboxHeading}>
                Inbox{totalCount > 0 ? <span className={css.inboxHeadingCount}> ({totalCount.toLocaleString()})</span> : null}
              </h1>
              {!readOnlyTab ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  {batchProgress ? (
                    <span
                      role="status"
                      data-testid="proposals-progress-indicator"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: '#1E63E9',
                        fontWeight: 600,
                      }}
                    >
                      <span>Scoring {batchProgress.done} / {batchProgress.total}…</span>
                      <span
                        aria-hidden="true"
                        style={{
                          width: 56,
                          height: 5,
                          borderRadius: 999,
                          background: '#DCE5F2',
                          overflow: 'hidden',
                          display: 'inline-block',
                        }}
                      >
                        <span
                          style={{
                            display: 'block',
                            height: '100%',
                            width: `${Math.min(100, Math.round((batchProgress.done / Math.max(1, batchProgress.total)) * 100))}%`,
                            background: '#1E63E9',
                          }}
                        />
                      </span>
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className={css.runAiBtn}
                    data-testid="run-proposals-now-btn"
                    disabled={runningProposals}
                    onClick={() => void handleRunProposalsNow()}
                  >
                    <Icon name="sparkle" size={13} />
                    <span>
                      {batchProgress
                        ? `Scoring ${batchProgress.done} / ${batchProgress.total}…`
                        : runningProposals
                          ? 'Scoring…'
                          : unscoredInboxCount !== null && unscoredInboxCount > 0
                            ? `Run AI proposals (${unscoredInboxCount})`
                            : 'Run AI proposals'}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>

            <div
              className={css.underlineTabBar}
              role="tablist"
              aria-label="Mail tabs"
              data-testid="inbox-triage-tabs"
              onKeyDown={(e) => {
                const order: Array<{ key: string; run: () => void }> = [
                  { key: 'needs_you', run: () => { setTriageTab('needs_you'); if (activeTab !== 'primary') switchMailTab('primary') } },
                  { key: 'ready', run: () => { setTriageTab('ready'); if (activeTab !== 'primary') switchMailTab('primary') } },
                  { key: 'promotions', run: () => { setTriageTab('promotions'); switchMailTab('promotions') } },
                  { key: 'bulk_cleanup', run: () => { setTriageTab('bulk_cleanup'); if (activeTab !== 'primary') switchMailTab('primary') } },
                  { key: 'bin', run: () => switchMailTab('bin') },
                  { key: 'spam', run: () => switchMailTab('spam') },
                ]
                const activeKey = activeTab === 'bin' || activeTab === 'spam' || activeTab === 'promotions'
                  ? activeTab
                  : triageTab
                const idx = order.findIndex((o) => o.key === activeKey)
                if (idx < 0) return
                let nextIdx = -1
                if (e.key === 'ArrowRight') nextIdx = (idx + 1) % order.length
                else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length
                else if (e.key === 'Home') nextIdx = 0
                else if (e.key === 'End') nextIdx = order.length - 1
                if (nextIdx >= 0) {
                  e.preventDefault()
                  order[nextIdx]!.run()
                }
              }}
            >
              <button
                id="nambox-mail-tab-primary"
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={!readOnlyTab && triageTab === 'needs_you'}
                className={`${css.underlineTab} ${!readOnlyTab && triageTab === 'needs_you' ? css.underlineTabActive : ''}`}
                data-testid="triage-tab-needs-you"
                onClick={() => {
                  setTriageTab('needs_you')
                  if (activeTab !== 'primary') switchMailTab('primary')
                }}
              >
                <span>Needs you</span>
                {totalCount > 0 && !readOnlyTab ? (
                  <span className={css.triageCount}>({totalCount})</span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={!readOnlyTab && triageTab === 'ready'}
                className={`${css.underlineTab} ${!readOnlyTab && triageTab === 'ready' ? css.underlineTabActive : ''}`}
                data-testid="triage-tab-ready"
                onClick={() => {
                  setTriageTab('ready')
                  if (activeTab !== 'primary') switchMailTab('primary')
                }}
              >
                <span>Ready to approve</span>
                {readyVisibleCount > 0 ? (
                  <span className={css.triageCount} data-testid="triage-ready-count">{readyVisibleCount}</span>
                ) : null}
              </button>
              <button
                id="nambox-mail-tab-promotions"
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={activeTab === 'promotions'}
                className={`${css.underlineTab} ${activeTab === 'promotions' ? css.underlineTabActive : ''}`}
                data-testid="triage-tab-promotions"
                onClick={() => {
                  setTriageTab('promotions')
                  switchMailTab('promotions')
                }}
              >
                <span>Promotions / Updates</span>
              </button>
              <button
                id="nambox-mail-tab-bulk-cleanup"
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={!readOnlyTab && triageTab === 'bulk_cleanup'}
                className={`${css.underlineTab} ${!readOnlyTab && triageTab === 'bulk_cleanup' ? css.underlineTabActive : ''}`}
                data-testid="inbox-tab-bulk-cleanup"
                onClick={() => {
                  setTriageTab('bulk_cleanup')
                  if (activeTab !== 'primary') switchMailTab('primary')
                }}
              >
                <span>Bulk Clean-up</span>
              </button>

              <span className={css.tabSpacer} />

              <button
                id="nambox-mail-tab-bin"
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={activeTab === 'bin'}
                className={`${css.underlineTabMuted} ${activeTab === 'bin' ? css.underlineTabActive : ''}`}
                onClick={() => switchMailTab('bin')}
              >
                Bin
              </button>
              <button
                id="nambox-mail-tab-spam"
                type="button"
                role="tab"
                aria-controls="nambox-inbox-tabpanel"
                aria-selected={activeTab === 'spam'}
                className={`${css.underlineTabMuted} ${activeTab === 'spam' ? css.underlineTabActive : ''}`}
                onClick={() => switchMailTab('spam')}
              >
                Spam
              </button>
            </div>

            {readOnlyTab ? (
              <div className={css.readOnlyBanner} role="status" data-testid="mail-readonly-banner">
                <span>
                  {activeTab === 'bin'
                    ? 'Read-only Bin view. Choose a mail and approve Restore to Inbox to move it back.'
                    : 'Read-only Spam view. Choose a mail and approve Not Spam to move it to Inbox.'}
                </span>
              </div>
            ) : triageTab === 'needs_you' ? (
              <div className={css.priorityRow}>
                <span className={css.priorityLabel}>Priority:</span>
                <div className={css.priorityPills} role="group" aria-label="Priority filter" data-testid="priority-filter-pills">
                  {(['all', 'high', 'medium', 'low'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={priorityFilter === p}
                      className={`${css.priorityPill} ${priorityFilter === p ? css.priorityPillActive : ''}`}
                      data-testid={`priority-pill-${p}`}
                      onClick={() => setPriorityFilter(p)}
                    >
                      {p === 'all' ? 'All' : p[0]!.toUpperCase() + p.slice(1)}
                    </button>
                  ))}
                </div>
                {activeLabel ? (
                  <button
                    type="button"
                    className={css.activeLabelChip}
                    data-testid="active-email-label-chip"
                    onClick={clearActiveLabel}
                    title="Clear email label filter"
                  >
                    <span>Email Label: {activeLabel}</span>
                    <span aria-hidden="true">× Clear</span>
                  </button>
                ) : null}
                {activeNbLabelDisplay ? (
                  <button
                    type="button"
                    className={css.activeLabelChip}
                    data-testid="active-nb-label-chip"
                    onClick={clearActiveNbLabel}
                    title="Clear NB label filter"
                  >
                    <span>NB Label: {activeNbLabelDisplay}</span>
                    <span aria-hidden="true">× Clear</span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {!hideWorkspaceChips ? (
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
            ) : null}
          </div>

          {!readOnlyTab && triageTab === 'bulk_cleanup' ? (
            <BulkCleanupTab
              onRescuePersist={async (item) => {
                const rec = await api.getRecord(item.id)
                let existingAi: Record<string, unknown> = {}
                const rawAi = rec.current.fields.ai_suggestion
                if (typeof rawAi === 'string' && rawAi.trim().startsWith('{')) {
                  try {
                    const parsed: unknown = JSON.parse(rawAi)
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      existingAi = parsed as Record<string, unknown>
                    }
                  } catch {
                    existingAi = {}
                  }
                } else if (rawAi && typeof rawAi === 'object' && !Array.isArray(rawAi)) {
                  existingAi = rawAi as Record<string, unknown>
                }
                submitNonceRef.current += 1
                const key = boundedKey('r3-bulk-keep', [rec.id, rec.current.content_hash], submitNonceRef.current)
                await api.editRecord(
                  rec.id,
                  rec.current.id,
                  rec.current.content_hash,
                  {
                    set: {
                      disposition: 'keep',
                      ai_suggestion: JSON.stringify({ ...existingAi, disposition: 'keep' }),
                    },
                  },
                  key,
                )
              }}
              onMutated={() => {
                cache.invalidate('shell:bootstrap')
                mail.reload()
              }}
            />
          ) : (
            <>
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

              {mail.refreshError && mail.status === 'ready' ? (
                <div
                  role="status"
                  className={css.batchBar}
                  data-testid="inbox-refresh-error-banner"
                  style={{ background: '#FEF3C7', borderColor: '#F59E0B', color: '#78350F' }}
                >
                  <span>Could not refresh mail — showing last loaded messages.</span>
                  <button type="button" className={css.button} style={{ marginTop: 0 }} onClick={mail.reload}>
                    Retry
                  </button>
                </div>
              ) : null}

              {mail.status === 'error' ? (
                <div role="alert" className={css.error} data-testid="inbox-cold-error">
                  <span>The mail could not load.</span>{' '}
                  <button type="button" className={css.button} style={{ marginTop: 0 }} onClick={mail.reload}>
                    Retry
                  </button>
                </div>
              ) : null}
              {mail.status === 'ready' && shown.length === 0 ? (
                <p className={css.note}>
                  {triageTab === 'ready'
                    ? 'No proposals ready to approve yet.'
                    : priorityFilter !== 'all'
                      ? `No ${priorityFilter} priority mail.`
                      : view !== null
                        ? `No mail in ${labelOf(view)}.`
                        : activeLabel
                          ? `No mail labeled ${activeLabel}.`
                          : activeNbLabelDisplay
                            ? `No mail with NB label ${activeNbLabelDisplay}.`
                            : activeTab !== 'primary'
                              ? `No mail in ${activeTab}.`
                              : 'No mail yet.'}
                </p>
              ) : null}

              <div className={css.listScrollArea}>
            <ul className={css.list} aria-label="Mail">
              {pageItems.map((m) => {
                const isCapture = isCaptureRecord(m)
                const isPhi = isMailPatientClassified(m, patientOverrides)
                const decrypted = ownerDecryptedViews[m.id]
                const safe = resolveSafeDisplay(m, isPhi, decrypted)
                const title = safe.title
                const senderDisplay = safe.sender
                const bodyText = safe.body
                const snippet = !safe.masked && bodyText && bodyText.trim() !== title.trim() ? bodySnippetOf(bodyText) : ''
                const capUrl = !safe.masked && isCapture ? text(m.current.fields.url) : ''
                const isSelected = m.id === current?.id
                const isExpanded = !isCompactViewport && expandedId === m.id
                const attachments = safe.masked ? [] : extractAttachments(m)
                const hasAttachments = !safe.masked && (attachments.length > 0 || m.current.fields.has_pdf === true)
                const hasQuarantined = !safe.masked && attachments.some((a) => a.quarantined)
                const rowTime = formatLocalTime(recordTimestampIso(m))

                return (
                  <li
                    key={m.id}
                    className={`${css.listItem} ${isSelected ? css.listItemActive : ''}`}
                    data-testid={`inbox-row-${m.id}`}
                  >
                    <div className={`${css.rowWrap} ${isSelected ? css.rowWrapActive : ''}`}>
                      {!readOnlyTab && !isCapture ? (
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
                        aria-expanded={isCompactViewport ? (isSelected && mobileDrawerOpen) : isExpanded}
                        onClick={(e) => {
                          lastRowTriggerRef.current = e.currentTarget
                          setSelected(m.id)
                          if (isCompactViewport) {
                            setMobileDrawerOpen(true)
                          } else {
                            setExpandedId((prev) => (prev === m.id ? null : m.id))
                          }
                        }}
                      >
                        {/* Clean 2-line card row matching frozen mockup */}
                        <span className={css.rowLineTop}>
                          <span className={css.rowSender} data-testid={`row-sender-${m.id}`}>{senderDisplay}</span>
                          <span className={css.rowTopMeta}>
                            <span className={css.rowTime} data-testid={`row-time-${m.id}`}>{rowTime}</span>
                            {hasAttachments ? (
                              <span
                                className={css.attachIcon}
                                title={`${attachments.length || 1} attachment(s)`}
                                aria-label="Has attachment"
                                data-testid={`row-attachment-${m.id}`}
                              >
                                <Icon name="paperclip" size={13} />
                              </span>
                            ) : null}
                            {hasQuarantined ? (
                              <span className={css.attachIcon} title="Quarantined attachment" aria-label="Quarantined attachment">
                                <Icon name="lock" size={13} />
                              </span>
                            ) : null}
                          </span>
                        </span>

                        <span className={css.rowLineBottom}>
                          <span className={css.rowSubjectWrap}>
                            <div className={css.title}>{title}</div>
                            {snippet && !isExpanded ? (
                              <span className={css.rowSnippet} data-testid={`row-snippet-${m.id}`}>
                                {snippet}
                              </span>
                            ) : null}
                          </span>
                          <span className={css.rowPills}>
                            {isCapture ? (
                              <span className={css.pillCapture} data-testid={`source-pill-${m.id}`}>
                                Quick Capture
                              </span>
                            ) : null}
                            {tagsOf(m).map((t) => (
                              <span
                                key={t}
                                className={css.workspacePill}
                                style={workspacePillStyle(t)}
                              >
                                {labelOf(t)}
                              </span>
                            ))}
                            {isPhi ? <span className={css.phiTag}>Patient / Classified</span> : null}
                          </span>
                        </span>
                      </button>
                    </div>

                    {isExpanded ? (
                      <div className={css.accordionBody} data-testid={`accordion-body-${m.id}`}>
                        {isPhi ? (
                          <div className={css.phiOwnerBanner} data-testid={`phi-owner-banner-${m.id}`}>
                            <Icon name="lock" size={13} />
                            <span>Patient / Classified · Encrypted (owner only · external AI gets anonymous Codebook case question only)</span>
                          </div>
                        ) : null}
                        <div className={css.accordionContent}>
                          {loadingBodyIds.has(m.id) ? (
                            <div className={css.meta} style={{ marginBottom: bodyText ? 6 : 0 }}>Loading full message…</div>
                          ) : null}
                          {bodyText || (!loadingBodyIds.has(m.id) ? 'No preview text available for this message.' : null)}
                        </div>
                        {capUrl && /^https?:\/\//i.test(capUrl) ? (
                          <div className={css.captureLinkRow}>
                            <a href={capUrl} target="_blank" rel="noreferrer noopener" className={css.captureLink}>
                              Open link
                            </a>
                          </div>
                        ) : null}
                        {attachments.length > 0 ? (
                          <div className={css.thumbStrip} data-testid={`attachment-thumbnails-${m.id}`}>
                            {attachments.map((att) => (
                              <div
                                key={att.id}
                                className={`${css.thumbCard} ${att.quarantined ? css.thumbQuarantined : ''}`}
                                data-testid={`thumb-${att.name}`}
                              >
                                <span className={`${css.thumbBadge} ${att.quarantined ? css.thumbBadgeQuarantine : att.isPdf ? css.thumbBadgePdf : css.thumbBadgeDoc}`}>
                                  {att.quarantined ? 'LOCK' : att.isPdf ? 'PDF' : 'DOC'}
                                </span>
                                <span className={css.thumbName}>{att.name}</span>
                                <span className={css.thumbSize}>· {formatBytes(att.sizeBytes)}</span>
                                {att.quarantined ? (
                                  <span className={css.thumbLock} data-testid={`thumb-quarantine-${att.name}`}>
                                    Quarantined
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

          {shown.length > 0 || hasNextPage || safePage > 1 ? (
            <nav className={css.paginationBar} aria-label="Inbox pagination" data-testid="inbox-pagination">
              <span data-testid="inbox-pagination-range">
                {shown.length === 0
                  ? `0 matches on page ${safePage}`
                  : `Showing ${(pageStart + 1).toLocaleString()}–${pageEnd.toLocaleString()} of ${totalCount.toLocaleString()}`}
              </span>
              <div className={css.paginationControls}>
                <button
                  type="button"
                  className={css.paginationBtn}
                  disabled={safePage <= 1}
                  data-testid="inbox-page-prev"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className={css.pageNumberBadge}>{safePage}</span>
                <button
                  type="button"
                  className={css.paginationBtn}
                  disabled={!hasNextPage}
                  data-testid="inbox-page-next"
                  onClick={() => {
                    if (hasNextPage) setPage((p) => p + 1)
                  }}
                >
                  Next
                </button>
              </div>
            </nav>
          ) : null}
            </>
          )}
        </div>

        {/* Drag-resizable collapsible right panel (V2-02) — stays mounted when collapsed to preserve draft */}
        {triageTab !== 'bulk_cleanup' && current && !isCompactViewport ? (
          <>
            {panelCollapsed ? (
              <div className={css.panelCollapsedCol}>
                <button
                  type="button"
                  className={css.button}
                  data-testid="inbox-panel-toggle"
                  onClick={() => setPersistedPanelCollapsed(false)}
                >
                  Expand panel
                </button>
              </div>
            ) : (
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label="Resize panel"
                aria-valuemin={MIN_PANEL_WIDTH}
                aria-valuemax={MAX_PANEL_WIDTH}
                aria-valuenow={panelWidth}
                data-testid="inbox-splitter"
                className={css.splitter}
                onMouseDown={startSplitterDrag}
                onPointerDown={startSplitterDrag}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault()
                    adjustPanelWidth(24)
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault()
                    adjustPanelWidth(-24)
                  }
                }}
              />
            )}
            <div
              className={css.panelCol}
              style={{ width: `${Math.max(MIN_PANEL_WIDTH, panelWidth)}px`, display: panelCollapsed ? 'none' : undefined }}
              hidden={panelCollapsed}
              data-testid="inbox-right-panel"
            >
              <MailPanel
                mail={current}
                ownerDecrypted={ownerDecryptedViews[current.id]}
                tagOptions={tagOptions}
                gmailLabelsAvailable={[...availableLabels]}
                nbLabelSuggestions={availableNbLabels.map((l) => l.label)}
                tagSuggestions={availableTags.map((t) => t.label)}
                sendAsAddresses={sendAsAddresses}
                readOnlyTab={readOnlyTab}
                activeTab={activeTab}
                isPatientClassified={isMailPatientClassified(current, patientOverrides)}
                patientLocalOnly={patientLocalOnly}
                masked={Boolean(currentSafeDisplay?.masked)}
                onTogglePatient={(next) => handleTogglePatient(current, next)}
                onCollapse={() => setPersistedPanelCollapsed(true)}
                onIgnoreAndBin={handleIgnoreAndBin}
                onQuickSpam={handleQuickSpam}
                onQuickUnread={handleQuickUnread}
                onQuickUnsubscribe={handleQuickUnsubscribe}
                onQuickSnooze={handleQuickSnooze}
                onQuickCalendar={handleQuickCalendar}
                onCommit={handleCommitPipeline}
                onApplySimilar={handleApplySimilar}
                onDeleteForever={handleDeleteForever}
                similarMails={similarForCurrent}
                engineProposals={currentEngineProposals}
                failedStep={failedStep}
                onRetryFailedStep={handleRetryFailedStep}
                commitTrigger={commitTrigger}
                suggestions={currentSuggestions}
                customCodebookTerms={customCodebookTerms}
                onAddCustomCodebookTerm={handleAddCustomCodebookTerm}
                onDeleteCustomCodebookTerm={handleDeleteCustomCodebookTerm}
                onReviseDraftWithAi={handleReviseDraftWithAi}
                onResummarize={handleResummarize}
                onRedraft={handleRedraft}
              />
            </div>
          </>
        ) : triageTab !== 'bulk_cleanup' && !isCompactViewport && shown.length ? (
          <div className={css.emptyPanelCol}>
            <div className={css.emptyPanelInner}>
              <Icon name="inbox" size={24} />
              <p className={css.note}>Pick a mail to see its plan and actions.</p>
            </div>
          </div>
        ) : null}
      </div>

      {/* Mobile / narrow viewport (<=1023px) slide-up bottom sheet Action Panel drawer */}
      {isCompactViewport && current ? (
        <div
          className={css.mobileDrawerBackdrop}
          style={mobileDrawerOpen ? undefined : { display: 'none' }}
          hidden={!mobileDrawerOpen}
          data-testid={mobileDrawerOpen ? 'mobile-action-backdrop' : 'mobile-action-backdrop-hidden'}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeMobileDrawer()
          }}
        >
          <div
            ref={mobileDrawerRef}
            className={css.mobileDrawerSheet}
            role={mobileDrawerOpen ? 'dialog' : undefined}
            aria-modal={mobileDrawerOpen ? 'true' : undefined}
            aria-label={mobileDrawerOpen ? 'Action panel' : undefined}
            data-testid={mobileDrawerOpen ? 'mobile-action-drawer' : 'mobile-action-drawer-hidden'}
          >
            <div className={css.mobileDrawerHeader}>
              <span className={css.mobileDrawerTitle}>
                {currentSafeDisplay?.title || 'Action Panel'}
              </span>
              <button
                ref={mobileDrawerCloseRef}
                type="button"
                className={css.mobileDrawerCloseBtn}
                aria-label="Close action panel"
                data-testid="mobile-drawer-close"
                onClick={closeMobileDrawer}
              >
                Close
              </button>
            </div>
            <div className={css.mobileDrawerBody}>
              {(!isCaptureRecord(current) || (currentSafeDisplay?.body && currentSafeDisplay.body.trim() !== currentSafeDisplay.title.trim())) ? (
                <div className={css.mobilePreviewBox}>
                  {currentSafeDisplay?.body || 'No preview text available for this message.'}
                </div>
              ) : null}
              <MailPanel
                mail={current}
                ownerDecrypted={ownerDecryptedViews[current.id]}
                tagOptions={tagOptions}
                gmailLabelsAvailable={[...availableLabels]}
                nbLabelSuggestions={availableNbLabels.map((l) => l.label)}
                tagSuggestions={availableTags.map((t) => t.label)}
                sendAsAddresses={sendAsAddresses}
                readOnlyTab={readOnlyTab}
                activeTab={activeTab}
                isPatientClassified={isMailPatientClassified(current, patientOverrides)}
                patientLocalOnly={patientLocalOnly}
                masked={Boolean(currentSafeDisplay?.masked)}
                onTogglePatient={(next) => handleTogglePatient(current, next)}
                onCollapse={closeMobileDrawer}
                hideCollapseButton
                onIgnoreAndBin={handleIgnoreAndBin}
                onQuickSpam={handleQuickSpam}
                onQuickUnread={handleQuickUnread}
                onQuickUnsubscribe={handleQuickUnsubscribe}
                onQuickSnooze={handleQuickSnooze}
                onQuickCalendar={handleQuickCalendar}
                onCommit={handleCommitPipeline}
                onApplySimilar={handleApplySimilar}
                onDeleteForever={handleDeleteForever}
                similarMails={similarForCurrent}
                engineProposals={currentEngineProposals}
                failedStep={failedStep}
                onRetryFailedStep={handleRetryFailedStep}
                commitTrigger={commitTrigger}
                suggestions={currentSuggestions}
                customCodebookTerms={customCodebookTerms}
                onAddCustomCodebookTerm={handleAddCustomCodebookTerm}
                onDeleteCustomCodebookTerm={handleDeleteCustomCodebookTerm}
                onReviseDraftWithAi={handleReviseDraftWithAi}
                onResummarize={handleResummarize}
                onRedraft={handleRedraft}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* Explicit confirmation modal before declassifying Patient / Classified mail (Critical #3) */}
      {declassifyTarget ? (
        <div
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80, padding: 16,
          }}
          role="dialog"
          aria-modal="true"
          aria-label="Confirm removing Patient / Classified protection"
          data-testid="declassify-confirm-modal"
        >
          <div style={{
            background: 'var(--window, #ffffff)', border: '1px solid var(--hairline)',
            borderRadius: 10, padding: 16, maxWidth: 420, width: '100%',
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>Remove Patient / Classified protection?</h3>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)' }}>
              <strong>{resolveSafeDisplay(declassifyTarget, true, ownerDecryptedViews[declassifyTarget.id]).title}</strong> will return to normal sensitivity.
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
  tagOptions,
  gmailLabelsAvailable = [],
  nbLabelSuggestions = [],
  tagSuggestions = [],
  sendAsAddresses,
  readOnlyTab,
  activeTab,
  isPatientClassified,
  patientLocalOnly = false,
  masked = false,
  onTogglePatient,
  onCollapse,
  hideCollapseButton = false,
  onIgnoreAndBin,
  onQuickSpam,
  onQuickUnread,
  onQuickUnsubscribe,
  onQuickSnooze,
  onQuickCalendar,
  onCommit,
  onApplySimilar,
  onDeleteForever,
  similarMails,
  engineProposals,
  failedStep,
  onRetryFailedStep,
  commitTrigger,
  suggestions,
  customCodebookTerms,
  onAddCustomCodebookTerm,
  onDeleteCustomCodebookTerm,
  onReviseDraftWithAi,
  onResummarize,
  onRedraft,
}: {
  mail: RecordView
  ownerDecrypted?: OwnerDecryptedContent | undefined
  tagOptions: FacetOption[]
  gmailLabelsAvailable?: string[]
  nbLabelSuggestions?: readonly string[]
  tagSuggestions?: readonly string[]
  sendAsAddresses: readonly string[]
  readOnlyTab: boolean
  activeTab: GmailTabKey
  isPatientClassified: boolean
  patientLocalOnly?: boolean
  masked?: boolean
  onTogglePatient: (next: boolean) => void
  onCollapse: () => void
  hideCollapseButton?: boolean
  onIgnoreAndBin: (m: RecordView) => void | Promise<void>
  onQuickSpam?: (m: RecordView) => void | Promise<void>
  onQuickUnread?: (m: RecordView) => void | Promise<void>
  onQuickUnsubscribe?: (m: RecordView, plan: UnsubscribePlanInfo) => void | Promise<void>
  onQuickSnooze?: (m: RecordView, snoozedUntilIso: string, snoozeNote?: string) => void | Promise<void>
  onQuickCalendar?: (m: RecordView, input: CreateCalendarEventInput) => Promise<CalendarEventItem | void> | void
  onCommit: (m: RecordView, draft: ProposalDraftState, opts?: { advanceNext?: boolean }) => void | Promise<void>
  onApplySimilar: (refs: SimilarMailRef[], draft: ProposalDraftState) => void | Promise<void>
  onDeleteForever: (m: RecordView) => void | Promise<void>
  similarMails: SimilarMailRef[]
  engineProposals: readonly EngineProposalOption[]
  failedStep: PartialFailureStep | null
  onRetryFailedStep: (step: PartialFailureStep) => void | Promise<void>
  commitTrigger: number
  suggestions: Proposal[]
  customCodebookTerms?: readonly CustomCodebookTerm[]
  onAddCustomCodebookTerm?: (term: string, token: string) => void | Promise<void>
  onDeleteCustomCodebookTerm?: (idOrToken: string) => void | Promise<void>
  onReviseDraftWithAi?: (
    m: RecordView,
    draft: ProposalDraftState,
    instruction: string,
    opts?: { edited_prompt?: string; force?: boolean; include_rolling_context?: boolean },
  ) => Promise<Partial<ProposalDraftState> & Record<string, unknown>>
  onResummarize?: (m: RecordView, draft: ProposalDraftState) => Promise<string>
  onRedraft?: (
    m: RecordView,
    draft: ProposalDraftState,
    opts?: { intent?: QuickReplyIntent; instruction?: string },
  ) => Promise<string | { reply_text: string; decode_mismatch?: boolean; assistant_note?: string }>
}) {
  const isCapture = isCaptureRecord(mail)
  const restoreLabel = activeTab === 'bin' ? 'Restore to Inbox' : 'Not Spam'
  const safe = resolveSafeDisplay(mail, isPatientClassified, ownerDecrypted)
  const panelTitle = safe.title
  const panelSender = safe.sender
  const panelTimeIso = recordTimestampIso(mail)

  if (readOnlyTab) {
    return (
      <section className={css.panelReadOnly} aria-label="Selected mail">
        <div className={css.panelHeader}>
          <div>
            <h2 style={{ margin: 0, fontSize: 16 }}>{panelTitle}</h2>
            <div className={css.meta}>{panelSender}</div>
          </div>
          {!hideCollapseButton ? (
            <button
              type="button"
              className={css.button}
              style={{ marginTop: 0 }}
              data-testid="inbox-panel-toggle"
              onClick={onCollapse}
            >
              Collapse
            </button>
          ) : null}
        </div>
        <p role="status" className={css.note} data-testid="inbox-panel-readonly" style={{ marginTop: 12 }}>
          Read-only view. Actions stay disabled until you approve {restoreLabel}.
        </p>
      </section>
    )
  }

  const topBodySlot = (
    <>
      {suggestions.map((p) => (
        <div key={p.id} className={css.card} data-testid="suggestion">
          <div className={css.cardLabel}>SUGGESTION</div>
          <div>{p.rationale}</div>
          <div className={css.source}>{proposalSource(p)}</div>
          <Link to="/approvals" className={css.button}>Decide in Approvals</Link>
        </div>
      ))}
      {!isCapture ? <StudyPanel key={mail.id} mailId={mail.id} tagOptions={tagOptions} /> : null}
    </>
  )

  return (
    <section className={css.panelSeamless} aria-label="Selected mail">
      <ProposalCommandCenter
        key={mail.id}
        mail={mail}
        tagOptions={tagOptions}
        gmailLabelsAvailable={gmailLabelsAvailable}
        nbLabelSuggestions={nbLabelSuggestions}
        tagSuggestions={tagSuggestions}
        sendAsAddresses={sendAsAddresses}
        similarMails={similarMails}
        engineProposals={engineProposals}
        isPatientClassified={isPatientClassified}
        patientLocalOnly={patientLocalOnly}
        masked={masked || safe.masked}
        onTogglePatient={onTogglePatient}
        onIgnoreAndBin={onIgnoreAndBin}
        {...(onQuickSpam ? { onQuickSpam } : {})}
        {...(onQuickUnread ? { onQuickUnread } : {})}
        {...(onQuickUnsubscribe ? { onQuickUnsubscribe } : {})}
        {...(onQuickSnooze ? { onQuickSnooze } : {})}
        {...(onQuickCalendar ? { onQuickCalendar } : {})}
        onCommit={onCommit}
        onApplySimilar={onApplySimilar}
        onDeleteForever={onDeleteForever}
        failedStep={failedStep}
        onRetryFailedStep={onRetryFailedStep}
        commitTrigger={commitTrigger}
        panelTitle={panelTitle}
        panelSender={panelSender}
        panelTimeIso={panelTimeIso}
        onCollapsePanel={onCollapse}
        hideCollapseButton={hideCollapseButton}
        topBodySlot={topBodySlot}
        {...(customCodebookTerms ? { customCodebookTerms } : {})}
        {...(onAddCustomCodebookTerm ? { onAddCustomCodebookTerm } : {})}
        {...(onDeleteCustomCodebookTerm ? { onDeleteCustomCodebookTerm } : {})}
        {...(onReviseDraftWithAi ? { onReviseDraftWithAi } : {})}
        {...(onResummarize ? { onResummarize } : {})}
        {...(onRedraft ? { onRedraft } : {})}
      />
    </section>
  )
}
