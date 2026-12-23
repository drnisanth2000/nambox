// GB4 (V2-36): Types and pure helpers for the 5-Step Proposal Command Center.
import type { FilingTarget, RecordView } from '../../api/contract'

export type RetentionMode = 'ignore' | 'one_liner' | 'summary_points' | 'full_mail'

/** Per-attachment action. Note: Gmail has NO "delete attachment" action — use "dont_save". */
export type AttachmentAction = 'save' | 'digest' | 'dont_save' | 'rename'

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

export interface MailAttachmentItem {
  id: string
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

export interface ProposalDraftState {
  retention: RetentionMode
  attachmentActions: Record<string, AttachmentAction>
  attachmentRenames: Record<string, string>
  filingTarget: FilingTarget
  filingFolder: string
  workspaces: string[]
  department: string
  gmailLabels: string[]
  removeInbox: boolean
  priority: PriorityLevel
  stage: TriageStage
  waitingOn: string
  tags: string[]
  disposition: GmailDisposition
  followUps: FollowUpAction[]
  replyText: string
  forwardTo: string
  taskTitle: string
  snoozeUntil: string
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

/** Extracts normalized attachment metadata from a canonical mail RecordView (supporting both importer `{ name, size, type }` and `{ name, size_bytes, mime, sha256 }`). */
export function extractAttachments(mail: RecordView): MailAttachmentItem[] {
  const raw = mail.current.fields.attachments
  if (!Array.isArray(raw)) return []
  const items: MailAttachmentItem[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `attachment-${i + 1}`
    const mime = typeof obj.mime === 'string' && obj.mime.trim()
      ? obj.mime.trim()
      : typeof obj.type === 'string' && obj.type.trim()
        ? obj.type.trim()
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
    const isPdf = mime.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(name)
    const inline = obj.inline === true
    const passwordProtected = obj.password_protected === true
    const quarantined = isQuarantinedFilename(name)
    const autoSkippedSignature = isInlineSignatureAttachment(name, sizeBytes, inline)
    items.push({
      id: `${mail.id}-att-${i}`,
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
