// Shared local 12-hour AM/PM timestamp formatting and human-readable audit labels (AGENTS.md Rule #4).

const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  'action.approve': 'Approved action',
  'action.refuse': 'Refused action',
  'action.create': 'Proposed action',
  'action.propose': 'Proposed action',
  'action.commit': 'Completed action',
  'action.execute': 'Completed action',
  'action.fail': 'Action failed',
  'action.cancel': 'Cancelled action',
  'proposal.approve': 'Approved proposal',
  'proposal.refuse': 'Refused proposal',
  'proposal.create': 'Created proposal',
  'record.create': 'Created record',
  'record.edit': 'Edited record',
  'record.erase': 'Erased record',
  'record.tag': 'Updated tags',
  'zoho.file_deal': 'Filed Zoho deal',
  'zoho.deal_create': 'Created Zoho deal',
  'zoho.deal_propose_filing': 'Proposed Zoho filing',
  'zoho.deal_stage_vendor_purchase': 'Moved Zoho deal to Vendor Purchase',
  'zoho.deal_stage_cost_receipt': 'Moved Zoho deal to Cost Receipt',
  'zoho.deal_stage_approved_zoho_filing': 'Filed Zoho deal',
  'capture.create': 'Quick capture saved',
  'gdrive_drop.import': 'Imported from Drive Inbox-Drop',
  'doc.export_gdrive': 'Exported document to Google Drive',
  'creator.approve_production': 'Approved Creator episode production',
  'creator.publish_episode': 'Published Creator episode',
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.passkey_register': 'Registered passkey',
  'auth.device_revoke': 'Revoked helper device',
  'device.pair': 'Paired device',
  'device.paired': 'Paired helper device',
  'device.revoke': 'Revoked device',
  'device.revoked': 'Revoked helper device',
  'device.pair_code_created': 'Created pairing code',
  'kill_switch.on': 'Turned on kill switch',
  'kill_switch.off': 'Turned off kill switch',
  'kill_switch.toggle': 'Updated kill switch',
  'rule.create': 'Created rule',
  'rule.edit': 'Updated rule',
  'rule.remove': 'Removed rule',
  'mail.sync': 'Synced Gmail',
  'mail.reply': 'Replied to email',
  'mail.new': 'Sent email',
  'mail.forward': 'Forwarded email',
  'mail.archive': 'Archived email',
  'mail.label_add': 'Added Gmail label',
  'mail.label_remove': 'Removed Gmail label',
  'mail.mark_read': 'Marked email read',
  'mail.mark_unread': 'Marked email unread',
  'mail.save_draft': 'Saved Gmail draft',
  'mail.trash': 'Moved email to Bin',
  'mail.trash_batch': 'Moved emails to Bin',
  'mail.untrash_batch': 'Restored emails from Bin',
  'mail.delete_forever': 'Deleted email permanently',
  'mail.unspam': 'Rescued email from Spam',
  'pdf.file': 'Filed PDF document',
  'file.cleanup': 'Cleaned up filed files',
  'agent.handoff': 'Handed off to helper',
  'budget.update': 'Updated AI budget',
  'setup.finish': 'Completed setup',
  'mcp.read': 'MCP read',
  'mcp.propose': 'MCP proposal created',
  'mcp.auth_denied': 'MCP access denied',
  'mcp.client_create': 'Created MCP client',
  'mcp.client_revoke': 'Revoked MCP client',
  'mcp.capture': 'Saved MCP capture note',
  'mcp.task': 'Saved MCP task',
  'mcp.reply_draft': 'Saved MCP reply draft',
  'vault.create': 'Saved encrypted vault item',
  'vault.update': 'Updated encrypted vault item',
  'vault.delete': 'Deleted encrypted vault item',
  'vault.export': 'Exported .nbvault bundle',
  'vault.import': 'Imported .nbvault bundle',
}

const AUDIT_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  committed: 'Completed',
  failed: 'Failed',
  refused: 'Declined',
  conflicted: 'Conflict',
  expired: 'Expired',
}

const AUDIT_REASON_LABELS: Readonly<Record<string, string>> = {
  kill_switch: 'Paused by Kill Switch',
  hash_mismatch: 'Action changed before approval',
  send_as_unverified: 'Send-As address not verified',
  proposal_expired: 'Proposal expired',
  proposal_not_pending: 'Already decided',
  record_moved: 'Record changed since last viewed',
  leak_check_hit: 'Blocked sensitive data',
}

export interface FormatLocalTimeOptions {
  includeDate?: boolean
  now?: Date
}

/**
 * Formats an ISO-8601 timestamp into local 12-hour AM/PM time (zero raw UTC strings).
 * Example: "Dec 24, 5:15 PM" (or "5:15 PM" when includeDate is false).
 */
export function formatLocalTime(
  iso: string | null | undefined,
  options: FormatLocalTimeOptions = {},
): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return '—'

  const includeDate = options.includeDate ?? true
  const refNow = options.now ?? new Date()
  const sameYear = date.getFullYear() === refNow.getFullYear()

  try {
    if (!includeDate) {
      return new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }).format(date)
    }
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(date)
  } catch {
    // Minimal deterministic local fallback if Intl options are unavailable.
    const h24 = date.getHours()
    const suffix = h24 >= 12 ? 'PM' : 'AM'
    const h12 = h24 % 12 || 12
    const mins = String(date.getMinutes()).padStart(2, '0')
    return `${h12}:${mins} ${suffix}`
  }
}

/** Convenience wrapper returning local date + 12-hour AM/PM time. */
export function formatLocalDateTime(iso: string | null | undefined): string {
  return formatLocalTime(iso, { includeDate: true })
}

/** Convenience wrapper returning local 12-hour AM/PM time only. */
export function formatLocalTimeOnly(iso: string | null | undefined): string {
  return formatLocalTime(iso, { includeDate: false })
}

/**
 * Converts a raw machine audit action code (e.g. "action.approve", "zoho.file_deal")
 * into a plain human-readable label.
 */
export function formatAuditAction(action: string): string {
  const key = action.trim().toLowerCase()
  if (!key) return 'Activity recorded'
  const known = AUDIT_ACTION_LABELS[key]
  if (known) return known

  const words = key
    .split(/[._:-]+/)
    .map((w) => w.trim())
    .filter(Boolean)
  if (words.length === 0) return 'Activity recorded'
  const first = words[0]!
  return `${first.charAt(0).toUpperCase()}${first.slice(1)} ${words.slice(1).join(' ')}`.trim()
}

/** Converts an audit outcome code into a plain human-readable status label. */
export function formatAuditOutcome(outcome: string): string {
  const key = outcome.trim().toLowerCase()
  if (!key) return ''
  const known = AUDIT_OUTCOME_LABELS[key]
  if (known) return known
  return `${key.charAt(0).toUpperCase()}${key.slice(1)}`
}

/** Converts a raw machine audit reason code (e.g. "kill_switch", "record_moved") into plain text. */
export function formatAuditReason(reason: string): string {
  const trimmed = reason.trim()
  if (!trimmed) return ''
  const known = AUDIT_REASON_LABELS[trimmed.toLowerCase()]
  if (known) return known
  return trimmed.replace(/_/g, ' ')
}

/**
 * Formats a Date as a local calendar date string ("YYYY-MM-DD") for <input type="date">.
 * Uses the browser's local timezone (IST on devices in India) so saved values match wall-clock selection.
 */
export function formatLocalDateInput(date: Date = new Date()): string {
  const safe = Number.isFinite(date.getTime()) ? date : new Date()
  const y = safe.getFullYear()
  const m = String(safe.getMonth() + 1).padStart(2, '0')
  const day = String(safe.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Formats a Date as a 24-hour local time string ("HH:MM") for <input type="time">.
 * Uses the browser's local timezone (IST on devices in India).
 */
export function formatLocalTimeInput(date: Date = new Date()): string {
  const safe = Number.isFinite(date.getTime()) ? date : new Date()
  const h = String(safe.getHours()).padStart(2, '0')
  const m = String(safe.getMinutes()).padStart(2, '0')
  return `${h}:${m}`
}

/**
 * Returns a local "HH:MM" string shifted forward by `hours` when it remains on the same local calendar day.
 * Returns "" when adding `hours` crosses midnight so an optional end-time input never precedes start time.
 */
export function addHoursSameDayLocalTimeInput(date: Date = new Date(), hours: number = 1): string {
  if (!Number.isFinite(hours) || hours <= 0) return ''
  const safe = Number.isFinite(date.getTime()) ? date : new Date()
  const shifted = new Date(safe.getTime() + hours * 60 * 60 * 1000)
  if (!Number.isFinite(shifted.getTime())) return ''
  if (formatLocalDateInput(shifted) !== formatLocalDateInput(safe)) return ''
  const startTime = formatLocalTimeInput(safe)
  const shiftedTime = formatLocalTimeInput(shifted)
  if (shiftedTime <= startTime) return ''
  return shiftedTime
}

