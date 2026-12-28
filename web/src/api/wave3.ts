// Round-3 Wave 3 (R3-12–R3-15): Typed web client helpers for Snooze/Unsnooze,
// /api/v1/views/snoozed, /api/v1/views/bulk-cleanup, and approval-gated §11 actions
// (mail.unsubscribe, mail.trash_batch, mail.untrash_batch, mail.spam, mail.mark_unread).
import type { ActionProposal, RecordView } from './contract'
import { CfReauthError, namboxFetch } from './http/transport'

export interface Wave3RequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  silent401?: boolean
  idempotencyKey?: string
}

export class Wave3ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'Wave3ApiError'
    this.status = status
    this.code = code
  }
}

export interface SnoozedMailItem {
  id: string
  record_id?: string
  title: string
  sender: string
  snoozed_until: string
  snooze_note: string | null
  snippet?: string | null
  workspaces?: string[]
  received_at?: string | null
}

export interface SnoozedMailResponse {
  items: SnoozedMailItem[]
  total_count: number
}

export interface BulkCleanupItem {
  id: string
  title: string
  sender: string
  sender_domain: string
  received_at: string
  snippet?: string | null
  proposed_disposition: 'bin' | 'spam' | 'unsubscribe' | string
  confidence: number | null
  has_attachments: boolean
  trusted_sender: boolean
  is_phi?: boolean
  unsubscribe_recommended?: boolean
}

export interface BulkCleanupGroup {
  sender: string
  sender_domain: string
  count: number
  trusted_sender?: boolean
  items: BulkCleanupItem[]
}

export interface BulkCleanupResponse {
  groups: BulkCleanupGroup[]
  total_count: number
}

export type SnoozeMutationResponse = RecordView

export interface UnsubscribePlanInfo {
  tier: 1 | 2 | 3
  tierLabel: string
  methodLabel: string
  targetDomain: string
  targetUrl?: string
  targetMailto?: string
  dkimVerified: boolean
}

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/
const SINGLE_ADDR_RE = /^[^\s@<>,"';]+@[^\s@<>,"';]+\.[^\s@<>,"';]+$/

/** Mirrors server/src/mail/out/unsubscribe.ts parseSanitizedMailto for preview accuracy. */
export function parseSanitizedMailtoPreview(rawMailto: string): { address: string; domain: string } | null {
  if (typeof rawMailto !== 'string' || CONTROL_CHAR_RE.test(rawMailto)) return null
  const trimmed = rawMailto.trim()
  if (!/^mailto:/i.test(trimmed)) return null
  const withoutScheme = trimmed.slice('mailto:'.length)
  const qIndex = withoutScheme.indexOf('?')
  const rawAddr = (qIndex >= 0 ? withoutScheme.slice(0, qIndex) : withoutScheme).trim()
  if (!rawAddr || rawAddr.includes(',') || rawAddr.includes(';')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawAddr).trim().toLowerCase()
  } catch {
    return null
  }
  if (CONTROL_CHAR_RE.test(decoded) || !SINGLE_ADDR_RE.test(decoded)) return null
  const at = decoded.lastIndexOf('@')
  const domain = decoded.slice(at + 1)
  if (!domain) return null
  return { address: decoded, domain }
}

function extractDomainFromSender(sender: string): string {
  const emailMatch = sender.match(/@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/)
  if (emailMatch?.[1]) return emailMatch[1].toLowerCase()
  return sender.trim().toLowerCase() || 'unknown sender'
}

function extractDomainFromUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.hostname.toLowerCase()
    }
  } catch {
    // ignore invalid URL
  }
  return null
}

/**
 * Inspects a mail record's List-Unsubscribe / DKIM metadata to present the exact
 * 3-tier unsubscribe plan in the confirmation popover before approval (R3-13).
 */
export function detectUnsubscribePlan(mail: RecordView): UnsubscribePlanInfo {
  const f = mail.current.fields ?? {}
  const sender = typeof f.sender === 'string' ? f.sender : ''
  const senderDomain = extractDomainFromSender(sender)
  const gmail = (f.gmail && typeof f.gmail === 'object' && !Array.isArray(f.gmail)
    ? f.gmail
    : {}) as Record<string, unknown>

  const rawListUnsub = typeof f.list_unsubscribe === 'string'
    ? f.list_unsubscribe
    : typeof gmail.list_unsubscribe === 'string'
      ? gmail.list_unsubscribe
      : ''
  const rawListUnsubPost = typeof f.list_unsubscribe_post === 'string'
    ? f.list_unsubscribe_post
    : typeof gmail.list_unsubscribe_post === 'string'
      ? gmail.list_unsubscribe_post
      : ''

  const authDkim = String(f.auth_dkim ?? gmail.auth_dkim ?? '').trim().toLowerCase()
  const dkimVerified = authDkim === 'pass' || f.dkim_verified === true || gmail.dkim_verified === true

  const directUrl = typeof f.list_unsubscribe_url === 'string' && f.list_unsubscribe_url.trim()
    ? f.list_unsubscribe_url.trim()
    : typeof gmail.list_unsubscribe_url === 'string' && gmail.list_unsubscribe_url.trim()
      ? gmail.list_unsubscribe_url.trim()
      : null
  const httpsMatch = directUrl
    ? [directUrl, directUrl]
    : (rawListUnsub.match(/<(https:\/\/[^>\s]+)>/i) ?? rawListUnsub.match(/(https:\/\/[^\s,>]+)/i))

  const directMailto = typeof f.list_unsubscribe_mailto === 'string' && f.list_unsubscribe_mailto.trim()
    ? f.list_unsubscribe_mailto.trim()
    : typeof gmail.list_unsubscribe_mailto === 'string' && gmail.list_unsubscribe_mailto.trim()
      ? gmail.list_unsubscribe_mailto.trim()
      : null
  const mailtoMatch = directMailto
    ? [directMailto, directMailto]
    : (rawListUnsub.match(/<(mailto:[^>\s]+)>/i) ?? rawListUnsub.match(/(mailto:[^\s,>]+)/i))

  const hasOneClickPost = f.list_unsubscribe_one_click === true
    || gmail.list_unsubscribe_one_click === true
    || /List-Unsubscribe=One-Click/i.test(rawListUnsubPost)
    || f.rfc8058_one_click === true
    || gmail.rfc8058_one_click === true

  if (httpsMatch?.[1] && /^https:\/\//i.test(httpsMatch[1]) && hasOneClickPost && dkimVerified) {
    const url = httpsMatch[1]
    return {
      tier: 1,
      tierLabel: 'Tier 1 · RFC 8058 One-Click POST (DKIM verified)',
      methodLabel: 'One-Click HTTPS POST',
      targetDomain: extractDomainFromUrl(url) ?? senderDomain,
      targetUrl: url,
      dkimVerified: true,
    }
  }

  if (mailtoMatch?.[1] && dkimVerified) {
    const parsedMailto = parseSanitizedMailtoPreview(mailtoMatch[1])
    if (parsedMailto && parsedMailto.domain === senderDomain) {
      return {
        tier: 2,
        tierLabel: 'Tier 2 · Stripped mailto: unsubscribe',
        methodLabel: 'Stripped mailto: (no tracking query params)',
        targetDomain: parsedMailto.domain,
        targetMailto: `mailto:${parsedMailto.address}`,
        dkimVerified: true,
      }
    }
  }

  return {
    tier: 3,
    tierLabel: 'Tier 3 · Local Mute + 30d Bin',
    methodLabel: 'Local Mute rule + move to Bin (30d)',
    targetDomain: senderDomain,
    dkimVerified,
  }
}

async function requestWave3Json<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  opts: Wave3RequestOptions = {},
): Promise<T> {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const headers: Record<string, string> = {}
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json'
    headers['Sec-Fetch-Site'] = 'same-origin'
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }

  let res: Response
  try {
    res = await namboxFetch(
      `${baseUrl}${path}`,
      {
        method,
        headers,
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      },
      {
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(method === 'GET' ? { readOnly: true } : {}),
      },
    )
  } catch (err) {
    if (err instanceof CfReauthError) throw err
    throw new Wave3ApiError(0, 'network_error', 'Could not reach the NamBox server.')
  }

  if (res.status === 401 && !opts.silent401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }

  const text = await res.text()
  let parsed: unknown = undefined
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
  }

  if (!res.ok) {
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    const code = typeof obj.code === 'string' ? obj.code : `http_${res.status}`
    const message = typeof obj.message === 'string' ? obj.message : `Request failed (${res.status})`
    throw new Wave3ApiError(res.status, code, message)
  }

  return (parsed ?? {}) as T
}

export async function snoozeMail(
  mailId: string,
  snoozedUntilIso: string,
  snoozeNote?: string,
  opts: Wave3RequestOptions = {},
): Promise<SnoozeMutationResponse> {
  const payload: Record<string, unknown> = {
    snoozed_until: snoozedUntilIso,
  }
  const trimmedNote = snoozeNote?.trim()
  if (trimmedNote) {
    payload.snooze_note = trimmedNote
  }
  return requestWave3Json<SnoozeMutationResponse>(
    'POST',
    `/api/v1/mail/${encodeURIComponent(mailId)}/snooze`,
    payload,
    opts,
  )
}

export async function unsnoozeMail(
  mailId: string,
  opts: Wave3RequestOptions = {},
): Promise<SnoozeMutationResponse> {
  return requestWave3Json<SnoozeMutationResponse>(
    'POST',
    `/api/v1/mail/${encodeURIComponent(mailId)}/unsnooze`,
    {},
    opts,
  )
}

function normalizeSnoozedItem(raw: unknown): SnoozedMailItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : typeof r.record_id === 'string' ? r.record_id : ''
  if (!id) return null
  const fields = (r.fields && typeof r.fields === 'object' && !Array.isArray(r.fields)
    ? r.fields
    : {}) as Record<string, unknown>
  const title = typeof r.title === 'string' && r.title.trim()
    ? r.title
    : typeof fields.title === 'string' && fields.title.trim()
      ? fields.title
      : '(no subject)'
  const sender = typeof r.sender === 'string' && r.sender.trim()
    ? r.sender
    : typeof fields.sender === 'string' && fields.sender.trim()
      ? fields.sender
      : 'Unknown sender'
  const snoozedUntil = typeof r.snoozed_until === 'string'
    ? r.snoozed_until
    : typeof fields.snoozed_until === 'string'
      ? fields.snoozed_until
      : ''
  const snoozeNote = typeof r.snooze_note === 'string'
    ? r.snooze_note
    : typeof fields.snooze_note === 'string'
      ? fields.snooze_note
      : null
  return {
    id,
    title,
    sender,
    snoozed_until: snoozedUntil,
    snooze_note: snoozeNote,
    ...(typeof r.snippet === 'string' ? { snippet: r.snippet } : {}),
    ...(Array.isArray(r.workspaces) ? { workspaces: r.workspaces.filter((w): w is string => typeof w === 'string') } : {}),
    ...(typeof r.received_at === 'string' ? { received_at: r.received_at } : {}),
  }
}

export async function listSnoozedMail(opts: Wave3RequestOptions = {}): Promise<SnoozedMailResponse> {
  const raw = await requestWave3Json<unknown>('GET', '/api/v1/views/snoozed', undefined, opts)
  const listSource = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? (Array.isArray((raw as Record<string, unknown>).items)
        ? (raw as Record<string, unknown>).items as unknown[]
        : Array.isArray((raw as Record<string, unknown>).rows)
          ? (raw as Record<string, unknown>).rows as unknown[]
          : [])
      : []
  const items = listSource.map(normalizeSnoozedItem).filter((x): x is SnoozedMailItem => x !== null)
  const totalCount = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).total_count === 'number'
    ? (raw as Record<string, unknown>).total_count as number
    : items.length
  return { items, total_count: totalCount }
}

function normalizeBulkItem(raw: unknown): BulkCleanupItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : typeof r.record_id === 'string' ? r.record_id : ''
  if (!id) return null
  const sender = typeof r.sender === 'string' && r.sender.trim() ? r.sender : 'Unknown sender'
  const senderDomain = typeof r.sender_domain === 'string' && r.sender_domain.trim()
    ? r.sender_domain.toLowerCase()
    : extractDomainFromSender(sender)
  const title = typeof r.title === 'string' && r.title.trim() ? r.title : '(no subject)'
  const receivedAt = typeof r.received_at === 'string'
    ? r.received_at
    : typeof r.sent_at === 'string'
      ? r.sent_at
      : typeof r.created_at === 'string'
        ? r.created_at
        : ''
  const confidence = typeof r.confidence === 'number' && Number.isFinite(r.confidence)
    ? r.confidence
    : null
  const hasAttachments = r.has_attachments === true || r.has_pdf === true
  const trustedSender = r.trusted_sender === true
  const isPhi = r.is_phi === true || r.sensitivity === 'phi' || r.patient_classified === true
  const proposedDisposition = typeof r.proposed_action === 'string' && r.proposed_action.trim()
    ? r.proposed_action
    : typeof r.proposed_disposition === 'string' && r.proposed_disposition.trim()
      ? r.proposed_disposition
      : typeof r.disposition === 'string' && r.disposition.trim()
        ? r.disposition
        : 'bin'
  const canUnsubscribe = r.can_unsubscribe === true || r.unsubscribe_recommended === true
  return {
    id,
    title,
    sender,
    sender_domain: senderDomain,
    received_at: receivedAt,
    ...(typeof r.snippet === 'string' ? { snippet: r.snippet } : {}),
    proposed_disposition: proposedDisposition,
    confidence,
    has_attachments: hasAttachments,
    trusted_sender: trustedSender,
    is_phi: isPhi,
    ...(canUnsubscribe ? { unsubscribe_recommended: true } : {}),
  }
}

export async function listBulkCleanupGroups(opts: Wave3RequestOptions = {}): Promise<BulkCleanupResponse> {
  const raw = await requestWave3Json<unknown>('GET', '/api/v1/views/bulk-cleanup', undefined, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}

  let groups: BulkCleanupGroup[] = []
  if (Array.isArray(obj.groups)) {
    groups = obj.groups
      .map((g): BulkCleanupGroup | null => {
        if (!g || typeof g !== 'object' || Array.isArray(g)) return null
        const grp = g as Record<string, unknown>
        const rawItems = Array.isArray(grp.items) ? grp.items : []
        const items = rawItems
          .map(normalizeBulkItem)
          .filter((item): item is BulkCleanupItem => item !== null && item.is_phi !== true)
        if (items.length === 0) return null
        const sender = typeof grp.sender === 'string' && grp.sender.trim()
          ? grp.sender
          : items[0]!.sender
        const senderDomain = typeof grp.sender_domain === 'string' && grp.sender_domain.trim()
          ? grp.sender_domain.toLowerCase()
          : items[0]!.sender_domain
        return {
          sender,
          sender_domain: senderDomain,
          count: items.length,
          ...(grp.trusted_sender === true ? { trusted_sender: true } : {}),
          items,
        }
      })
      .filter((g): g is BulkCleanupGroup => g !== null)
  } else if (Array.isArray(obj.items)) {
    const bySender = new Map<string, BulkCleanupGroup>()
    for (const rawItem of obj.items) {
      const item = normalizeBulkItem(rawItem)
      if (!item || item.is_phi) continue
      const key = item.sender.toLowerCase()
      const existing = bySender.get(key)
      if (existing) {
        existing.items.push(item)
        existing.count = existing.items.length
        if (item.trusted_sender) existing.trusted_sender = true
      } else {
        bySender.set(key, {
          sender: item.sender,
          sender_domain: item.sender_domain,
          count: 1,
          ...(item.trusted_sender ? { trusted_sender: true } : {}),
          items: [item],
        })
      }
    }
    groups = Array.from(bySender.values()).sort((a, b) => b.count - a.count)
  }

  const totalCount = groups.reduce((acc, g) => acc + g.items.length, 0)
  return { groups, total_count: totalCount }
}

export interface ProposeAndApproveInput {
  actionType: string
  params: Record<string, unknown>
  rationale: string
  aboutRecordId: string | null
  idempotencyKey: string
}

/**
 * Approval-gated §11 helper: creates an ActionProposal via POST /api/v1/actions and immediately
 * approves it with its returned action_hash via POST /api/v1/actions/:id/approve.
 * Used for Wave 3 actions (mail.unsubscribe, mail.trash_batch, mail.untrash_batch, mail.spam, etc.)
 * without modifying the shared contract.ts/actions.ts files.
 */
export async function proposeAndApproveAction(
  input: ProposeAndApproveInput,
  opts: Wave3RequestOptions = {},
): Promise<ActionProposal> {
  const created = await requestWave3Json<ActionProposal>(
    'POST',
    '/api/v1/actions',
    {
      action_type: input.actionType,
      params: input.params,
      rationale: input.rationale,
      about_record_id: input.aboutRecordId,
    },
    {
      ...opts,
      idempotencyKey: input.idempotencyKey,
    },
  )
  const approveKey = `${input.idempotencyKey}-ok`.slice(0, 195)
  const approved = await requestWave3Json<ActionProposal>(
    'POST',
    `/api/v1/actions/${encodeURIComponent(created.id)}/approve`,
    { shown_action_hash: created.action_hash },
    {
      ...opts,
      idempotencyKey: approveKey,
    },
  )
  return approved
}
