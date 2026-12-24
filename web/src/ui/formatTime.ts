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
  'capture.create': 'Quick capture saved',
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.passkey_register': 'Registered passkey',
  'device.pair': 'Paired device',
  'device.revoke': 'Revoked device',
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
}

const AUDIT_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  committed: 'Completed',
  failed: 'Failed',
  refused: 'Declined',
  conflicted: 'Conflict',
  expired: 'Expired',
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
