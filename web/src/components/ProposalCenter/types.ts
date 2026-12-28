// GB4 (V2-36): Types and pure helpers for the 5-Step Proposal Command Center.
import type { FilingTarget, RecordView } from '../../api/contract'
import type { StagedReplyAttachment } from '../../api/wave4'

export type RetentionMode = 'ignore' | 'one_liner' | 'summary_points' | 'full_mail'

/** Per-attachment action. Note: Gmail has NO "delete attachment" action — use "dont_save". */
export type AttachmentAction = 'save' | 'save_summary' | 'digest' | 'dont_save' | 'rename'

export type PriorityLevel = 'low' | 'normal' | 'high' | 'urgent'

export type TriageStage = 'inbox' | 'needs_action' | 'waiting' | 'scheduled' | 'done'

/** 5A · Exclusive Gmail Disposition. */
export type GmailDisposition = 'keep' | 'archive' | 'bin' | 'spam'

/** 5B · Multi-select Follow-Up Actions. */
export type FollowUpAction =
  | 'reply_all'
  | 'forward'
  | 'draft'
  | 'task'
  | 'event'
  | 'open_link'
  | 'zoho_ledger'
  | 'snooze'
  | 'download'
  | 'patient_classified'
  | 'pin'
  | 'mark_duplicate'

export type ReplySendMode = 'save_draft' | 'send' | 'leave_it'

export interface MailAttachmentItem {
  id: string
  /** Real source attachment identifier (id, sha256, hash, or filename) for server stage-from-mail lookups. */
  sourceRef: string
  name: string
  mime: string
  sizeBytes: number
  /** Verified 64-char hex SHA-256 hash when available; null when absent (never fabricated). */
  sha256: string | null
  isPdf: boolean
  inline?: boolean
  passwordProtected?: boolean
  quarantined: boolean
  autoSkippedSignature: boolean
}

export interface CustomCodebookRule {
  id?: string
  term: string
  token: string
}

export interface ProposedNewTaxonomy {
  tags?: string[]
  nb_labels?: string[]
}

export interface ProposalDraftState {
  retention: RetentionMode
  includeFileInNb?: boolean
  editableSummary?: string
  attachmentActions: Record<string, AttachmentAction>
  attachmentRenames: Record<string, string>
  includeAttachment?: boolean
  filingTarget: FilingTarget
  filingFolder: string
  separateLocalPath?: boolean
  localFilingFolder?: string
  filingFileName?: string | null
  filingPasswordProtected?: boolean
  filingFyFolder?: string | null
  filingCategory?: string
  filingPermanent?: boolean
  filingWorkspace?: string
  filingValid?: boolean
  filingError?: string | null
  includeCategorisation?: boolean
  workspaces: string[]
  department: string
  gmailLabels: string[]
  nbLabels?: string[]
  removeInbox: boolean
  priority: PriorityLevel
  stage: TriageStage
  waitingOn: string
  tags: string[]
  disposition: GmailDisposition
  includeFollowUp?: boolean
  followUps: FollowUpAction[]
  replyText: string
  replySendMode?: ReplySendMode
  replyFrom?: string
  replyTo?: string
  replyAttachments?: StagedReplyAttachment[]
  forwardTo: string
  taskTitle: string
  snoozeUntil: string
  snoozeDate?: string
  snoozeTime?: string
  snoozeNote?: string
  calendarSummary?: string
  calendarDate?: string
  calendarTime?: string
  markUnread?: boolean
  internalRemark: string
  aiInstruction: string
  learnRule: boolean
}

export interface PartialFailureStep {
  mailId: string
  stepKey: string
  label: string
  error: string
  idempotencyKey: string
  draft: ProposalDraftState
  /** True when the failure was a network/5xx error (safe to reuse the same idempotency key on retry). */
  retryableWithSameKey?: boolean
}

export type ProposalEngineKey = 'ai' | 'decision' | 'ml' | 'rules'

export interface EngineProposalOption {
  engine: ProposalEngineKey
  label: string
  status: 'ready' | 'not_run'
  workspaces: string[]
  tags: string[]
  disposition: GmailDisposition | null
  rationale?: string
  confidence?: number
  redactedPrompt?: string
  rawResponse?: string
  plan_sentence?: string
  summary?: string
  retention?: RetentionMode
  priority?: PriorityLevel
  email_labels?: string[]
  nb_labels?: string[]
  proposed_new_taxonomy?: ProposedNewTaxonomy
  needs_reply?: boolean
  reply_send_mode?: ReplySendMode
  reply_draft?: string
  winning_engine?: ProposalEngineKey
  decode_mismatch?: boolean
  unsubscribe_recommended?: boolean
  assistant_note?: string
  context_layers_used?: string[]
  rolling_context_layers?: string[]
}

export interface SimilarMailRef {
  id: string
  versionId: string
  contentHash: string
  workspace: string
  title: string
}

const QUARANTINE_EXT_RE = /\.(?:exe|xlsm|bat|cmd|scr|vbs|js|msi|ps1|com|pif)$/i
const SIGNATURE_IMG_RE = /(?:^|[_-])(?:sig|signature|logo|icon|badge|spacer)[_.-].*\.(?:png|gif|jpg|jpeg)$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

export function isQuarantinedFilename(name: string): boolean {
  const normalized = name.normalize('NFKC').replace(/[\p{Cf}\s]+/gu, '').replace(/\.+$/g, '')
  return QUARANTINE_EXT_RE.test(normalized)
}

export function isInlineSignatureAttachment(name: string, sizeBytes: number, inline?: boolean): boolean {
  if (isQuarantinedFilename(name)) return false
  const isImage = /\.(?:png|gif|jpe?g)$/i.test(name)
  if (!isImage) return false
  return Boolean(inline && sizeBytes > 0 && sizeBytes < 15_000) || (sizeBytes > 0 && sizeBytes < 10_000 && SIGNATURE_IMG_RE.test(name))
}

/**
 * Derives an accurate human-readable document type (Invoice vs Receipt vs Bill vs Report vs Statement)
 * from attachment filenames and email subject so invoices are never mislabelled as "Statement".
 */
export function deriveFilingDocType(mail: RecordView, attachments: readonly MailAttachmentItem[]): string {
  const haystack = [
    ...attachments.filter((a) => !a.quarantined).map((a) => a.name),
    typeof mail.current.fields.title === 'string' ? mail.current.fields.title : '',
  ]
    .join(' ')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
  if (/\b(?:gst\s*)?inv(?:oice)?\b/.test(haystack)) return 'Invoice'
  if (/\breceipt\b/.test(haystack)) return 'Receipt'
  if (/\bbill\b/.test(haystack)) return 'Bill'
  if (/\b(?:lab|diagnostic|pathology|test)\s*report\b|\breport\b/.test(haystack)) return 'Report'
  if (/\bstatement\b/.test(haystack)) return 'Statement'
  if (/\bpolicy\b|\binsurance\b/.test(haystack)) return 'Policy'
  return 'Document'
}

/**
 * Extracts a YYYY-MM-DD document date from a mail's sent_at / received_at / created_at.
 */
export function extractDocumentDateIso(mail: RecordView): string {
  const rawDate = typeof mail.current.fields.sent_at === 'string'
    ? mail.current.fields.sent_at
    : typeof mail.current.fields.received_at === 'string'
      ? mail.current.fields.received_at
      : mail.current.created_at
  const parsed = new Date(rawDate)
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Computes the India April–March Financial Year folder label (e.g. `FY2026-27`) from a mail's
 * document/sent date (`sent_at`, `received_at`, or `created_at`).
 */
export function deriveIndiaFy(mail: RecordView): string {
  const rawDate = typeof mail.current.fields.sent_at === 'string'
    ? mail.current.fields.sent_at
    : typeof mail.current.fields.received_at === 'string'
      ? mail.current.fields.received_at
      : mail.current.created_at
  const parsed = new Date(rawDate)
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() // 0-indexed: Jan=0, Mar=2, Apr=3
  const startYear = month >= 3 ? year : year - 1
  const endShort = String((startYear + 1) % 100).padStart(2, '0')
  return `FY${startYear}-${endShort}`
}

/**
 * Extracts normalized attachment metadata from a canonical mail RecordView, reading BOTH
 * `mail.current.attachments` (when present) and `mail.current.fields.attachments` so staging
 * synthetic PDF/DOCX/XLSX attachments appear automatically.
 */
export function extractAttachments(mail: RecordView): MailAttachmentItem[] {
  const currentWithAtts = mail.current as unknown as { attachments?: unknown }
  const topLevelRaw = Array.isArray(currentWithAtts.attachments) ? currentWithAtts.attachments : []
  const fieldsRaw = Array.isArray(mail.current.fields.attachments) ? mail.current.fields.attachments : []
  const combined = [...topLevelRaw, ...fieldsRaw]
  if (combined.length === 0) return []
  const items: MailAttachmentItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < combined.length; i += 1) {
    const entry = combined[i]
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const name = typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : typeof obj.filename === 'string' && obj.filename.trim()
        ? obj.filename.trim()
        : `attachment-${i + 1}`
    const mime = typeof obj.mime === 'string' && obj.mime.trim()
      ? obj.mime.trim()
      : typeof obj.type === 'string' && obj.type.trim()
        ? obj.type.trim()
        : typeof obj.content_type === 'string' && obj.content_type.trim()
          ? obj.content_type.trim()
          : 'application/octet-stream'
    const sizeBytes = typeof obj.size_bytes === 'number' && Number.isFinite(obj.size_bytes)
      ? obj.size_bytes
      : typeof obj.size === 'number' && Number.isFinite(obj.size)
        ? obj.size
        : 0
    const rawSha = typeof obj.sha256 === 'string'
      ? obj.sha256.trim()
      : typeof obj.blob_sha256 === 'string'
        ? obj.blob_sha256.trim()
        : ''
    const sha256 = SHA256_HEX_RE.test(rawSha) ? rawSha.toLowerCase() : null
    const dedupKey = sha256 ? `sha:${sha256}` : `ns:${name.toLowerCase()}::${sizeBytes}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const rawSourceId = typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim()
      : sha256
        ?? (typeof obj.hash === 'string' && obj.hash.trim()
          ? obj.hash.trim()
          : name)
    const isPdf = mime.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(name)
    const inline = obj.inline === true
    const passwordProtected = obj.password_protected === true
    const quarantined = isQuarantinedFilename(name)
    const autoSkippedSignature = isInlineSignatureAttachment(name, sizeBytes, inline)
    items.push({
      id: `${mail.id}-att-${items.length}`,
      sourceRef: rawSourceId,
      name,
      mime,
      sizeBytes,
      sha256,
      isPdf,
      inline,
      passwordProtected,
      quarantined,
      autoSkippedSignature,
    })
  }
  return items
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Builds a human-readable Hazel-style "Next time…" preview showing ONLY the fields
 * that `createRule` actually stores (`when.sender`, `then.add_tags`, `then.action`).
 */
export function buildHazelRulePreview(sender: string, draft: ProposalDraftState): string {
  const who = sender.trim() || 'this sender'
  const actions: string[] = []
  if (draft.workspaces.length > 0) {
    actions.push(`Workspace: ${draft.workspaces.join(', ')}`)
  }
  const dispLabel: Record<GmailDisposition, string> = {
    keep: 'Keep in Inbox',
    archive: 'Archive',
    bin: 'Move to Bin (30d)',
    spam: 'Move to Bin (30d)',
  }
  actions.push(dispLabel[draft.disposition])
  return `Next time mail from ${who} arrives → ${actions.join(' · ')}`
}
