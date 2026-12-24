// GB10 (V2-37): Typed web client helpers for Quick Capture (`/api/v1/capture`)
// and owner-only scoped iPhone Shortcut tokens (`/api/v1/capture/tokens`).

export type CaptureSource = 'web_modal' | 'iphone_shortcut' | 'share_sheet'

export interface CapturePayload {
  text: string
  title?: string
  url?: string
  workspace?: string
  tags?: string[]
  source?: CaptureSource
}

export interface CaptureReceipt {
  record_id: string
  version_id: string
  event_id: string
  content_hash: string
  title: string
  kind: 'note'
  record_kind: 'capture'
  source_channel: CaptureSource
  inbox_state: 'triage'
  created_at: string
  replayed?: boolean
}

export interface PublicCaptureToken {
  id: string
  label: string
  scope: 'capture:write'
  created_at: string
  expires_at: string
  revoked_at: string | null
  last_used_at: string | null
  active: boolean
}

export interface AppleShortcutSetup {
  name: string
  endpoint: string
  method: 'POST'
  headers: {
    Authorization: string
    'Content-Type': 'application/json'
    'Idempotency-Key': string
  }
  body_template: {
    text: string
    source: 'iphone_shortcut'
  }
  steps: readonly string[]
}

export interface MintedCaptureToken extends PublicCaptureToken {
  token: string
  shortcut_setup: AppleShortcutSetup
}

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

export async function submitQuickCapture(
  payload: CapturePayload,
  idempotencyKey?: string,
): Promise<CaptureReceipt> {
  const res = await fetch('/api/v1/capture', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Capture request failed (${res.status})`
    throw new Error(message)
  }
  return data as CaptureReceipt
}

export async function listCaptureTokens(): Promise<{
  tokens: PublicCaptureToken[]
  shortcut_setup: AppleShortcutSetup
}> {
  const res = await fetch('/api/v1/capture/tokens', { credentials: 'same-origin' })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not load capture tokens (${res.status})`
    throw new Error(message)
  }
  return data as { tokens: PublicCaptureToken[]; shortcut_setup: AppleShortcutSetup }
}

export async function mintCaptureToken(label: string, ttlDays = 90): Promise<MintedCaptureToken> {
  const res = await fetch('/api/v1/capture/tokens', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label, ttl_days: ttlDays }),
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not create capture token (${res.status})`
    throw new Error(message)
  }
  return data as MintedCaptureToken
}

export async function revokeCaptureToken(tokenId: string): Promise<{ id: string; revoked: true; revoked_at: string }> {
  const res = await fetch(`/api/v1/capture/tokens/${encodeURIComponent(tokenId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not revoke capture token (${res.status})`
    throw new Error(message)
  }
  return data as { id: string; revoked: true; revoked_at: string }
}
