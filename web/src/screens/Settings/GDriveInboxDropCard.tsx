// W2-D7: Google Drive Inbox-Drop (24/7) Settings card.
// Shows the `NamBox/Inbox-Drop` folder, last sync time, 1-click Sync button,
// explicit opt-in `drive.readonly` toggle with scope badge and reconnect CTA,
// a calm "Connect Google Drive first" state when disconnected, accurate sync
// outcome summaries, a distinct load-error alert with Retry, and V2-25 wipe on 401/CF re-auth.
import { useCallback, useEffect, useRef, useState } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import {
  getInboxDropStatus,
  requestDriveAuthUrl,
  syncInboxDropNow,
  updateInboxDropSettings,
  type DriveAuthUrlResponse,
  type InboxDropSettingsResponse,
  type InboxDropStatus,
  type InboxDropSyncResponse,
} from '../../api/inboxDrop'
import { formatLocalDateTime } from '../../ui/formatTime'
import css from './Settings.module.css'

const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

export interface GDriveInboxDropCardProps {
  /** Optional dependency injection for unit tests. */
  loadStatus?: () => Promise<InboxDropStatus>
  syncNow?: () => Promise<InboxDropSyncResponse>
  updateSettings?: (input: { allow_gdrive_readonly: boolean }) => Promise<InboxDropSettingsResponse>
  requestAuthUrl?: (opts?: { include_readonly?: boolean }) => Promise<DriveAuthUrlResponse>
  navigateToAuthUrl?: (url: string) => void
}

const DEFAULT_DISCONNECTED_STATUS: InboxDropStatus = {
  connected: false,
  folder_path: 'NamBox/Inbox-Drop',
  folder_id: null,
  last_sync_at: null,
  last_sync_result: null,
  synced_count: 0,
  pdf_text_extraction_enabled: false,
  allow_gdrive_readonly: false,
  has_readonly_scope: false,
  scope: DRIVE_FILE_SCOPE,
}

/** Validates that a Google Drive OAuth redirect URL points strictly to https://accounts.google.com/o/oauth2/*. */
export function isValidGoogleOAuthUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false
  try {
    const parsed = new URL(raw)
    return (
      parsed.protocol === 'https:'
      && parsed.origin === 'https://accounts.google.com'
      && parsed.pathname.startsWith('/o/oauth2/')
    )
  } catch {
    return false
  }
}

function defaultNavigateToAuthUrl(url: string): void {
  if (typeof window !== 'undefined') {
    window.location.assign(url)
  }
}

function formatSyncSummary(res: InboxDropSyncResponse): { text: string; isError: boolean } {
  const parts: string[] = []
  if (res.imported > 0) {
    parts.push(`imported ${res.imported} new ${res.imported === 1 ? 'file' : 'files'}`)
  }
  if (res.skipped_existing > 0) {
    parts.push(`${res.skipped_existing} already imported`)
  }
  if (res.skipped_oversized > 0) {
    parts.push(`${res.skipped_oversized} skipped (over 15 MiB)`)
  }
  if (res.failed > 0) {
    parts.push(`${res.failed} failed`)
  }

  if (res.failed > 0 && res.imported === 0) {
    return {
      text: `Sync finished with errors for ${res.folder_path}: ${parts.join(', ')}.`,
      isError: true,
    }
  }
  if (res.scanned === 0) {
    return {
      text: `Checked ${res.folder_path} — no files waiting.`,
      isError: false,
    }
  }
  return {
    text: `Checked ${res.folder_path}: ${parts.join(', ')}.`,
    isError: false,
  }
}

export function GDriveInboxDropCard({
  loadStatus = getInboxDropStatus,
  syncNow = () => syncInboxDropNow(),
  updateSettings = updateInboxDropSettings,
  requestAuthUrl = requestDriveAuthUrl,
  navigateToAuthUrl = defaultNavigateToAuthUrl,
}: GDriveInboxDropCardProps) {
  const [status, setStatus] = useState<InboxDropStatus>(DEFAULT_DISCONNECTED_STATUS)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [savingSetting, setSavingSetting] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const authEpochRef = useRef(0)
  const dataGenRef = useRef(0)

  const allowReadonly = status.allow_gdrive_readonly === true
  const hasReadonlyScope = status.has_readonly_scope === true
  const scopeLabel = hasReadonlyScope ? 'drive.file + drive.readonly' : 'drive.file'
  const needsReconnect = status.connected && allowReadonly !== hasReadonlyScope

  const fetchStatus = useCallback(async () => {
    const epoch = authEpochRef.current
    const gen = ++dataGenRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const res = await loadStatus()
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      if (res && typeof res === 'object') {
        setStatus({
          ...DEFAULT_DISCONNECTED_STATUS,
          ...res,
        })
      }
    } catch (err) {
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      const msg = err instanceof Error ? err.message : 'Could not load Google Drive Inbox-Drop status.'
      // Treat 501/not-built calmly as disconnected; surface 500/network errors with Retry.
      if (/not configured|not built|501/i.test(msg)) {
        setStatus(DEFAULT_DISCONNECTED_STATUS)
      } else {
        setLoadError(msg)
      }
    } finally {
      if (epoch === authEpochRef.current && gen === dataGenRef.current) {
        setLoading(false)
      }
    }
  }, [loadStatus])

  useEffect(() => {
    void fetchStatus()
  }, [fetchStatus])

  // V2-25: Deterministic wipe on 401 / CF Access re-auth.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const wipeState = () => {
      authEpochRef.current += 1
      dataGenRef.current += 1
      setStatus(DEFAULT_DISCONNECTED_STATUS)
      setLoading(false)
      setLoadError(null)
      setSyncing(false)
      setSavingSetting(false)
      setReconnecting(false)
      setMessage(null)
      setError(null)
    }
    window.addEventListener('nambox:unauthorized', wipeState)
    window.addEventListener(CF_REAUTH_EVENT, wipeState)
    return () => {
      window.removeEventListener('nambox:unauthorized', wipeState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeState)
    }
  }, [])

  async function handleSync() {
    const epoch = authEpochRef.current
    setSyncing(true)
    setMessage(null)
    setError(null)
    try {
      const res = await syncNow()
      if (epoch !== authEpochRef.current) return
      setStatus((prev) => ({
        ...prev,
        connected: true,
        folder_path: res.folder_path || prev.folder_path,
        folder_id: res.folder_id || prev.folder_id,
        last_sync_at: res.synced_at,
        last_sync_result: {
          folder_id: res.folder_id,
          folder_path: res.folder_path,
          scanned: res.scanned,
          imported: res.imported,
          skipped_existing: res.skipped_existing,
          skipped_oversized: res.skipped_oversized,
          failed: res.failed,
          synced_at: res.synced_at,
        },
        synced_count: prev.synced_count + res.imported,
      }))
      const summary = formatSyncSummary(res)
      if (summary.isError) {
        setError(summary.text)
      } else {
        setMessage(summary.text)
      }
      // Re-fetch authoritative status after sync so imported counts stay accurate across retries/dedup.
      const followGen = ++dataGenRef.current
      try {
        const fresh = await loadStatus()
        if (
          epoch === authEpochRef.current
          && followGen === dataGenRef.current
          && fresh
          && typeof fresh === 'object'
        ) {
          setStatus({
            ...DEFAULT_DISCONNECTED_STATUS,
            ...fresh,
          })
        }
      } catch {
        // Keep optimistic sync state if follow-up status refresh fails transiently.
      }
    } catch (err) {
      if (epoch !== authEpochRef.current) return
      setError(err instanceof Error ? err.message : 'Could not sync Google Drive Inbox-Drop.')
    } finally {
      if (epoch === authEpochRef.current) {
        setSyncing(false)
      }
    }
  }

  async function handleToggleReadonly(next: boolean) {
    const epoch = authEpochRef.current
    const gen = ++dataGenRef.current
    setSavingSetting(true)
    setMessage(null)
    setError(null)
    try {
      const saved = await updateSettings({ allow_gdrive_readonly: next })
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      setStatus((prev) => ({
        ...prev,
        allow_gdrive_readonly: saved.allow_gdrive_readonly,
        has_readonly_scope: saved.has_readonly_scope,
        scope: saved.scope,
      }))
      if (saved.reconnect_required) {
        setMessage(
          saved.allow_gdrive_readonly
            ? 'Opt-in saved. Reconnect Google Drive below to apply drive.readonly.'
            : 'Least-privilege default saved. Reconnect Google Drive below to revert to drive.file only.',
        )
      } else {
        setMessage(
          saved.allow_gdrive_readonly
            ? 'Opt-in saved. Google Drive will request drive.file + drive.readonly when you connect.'
            : 'Least-privilege default saved (drive.file only).',
        )
      }
    } catch (err) {
      if (epoch !== authEpochRef.current || gen !== dataGenRef.current) return
      setError(err instanceof Error ? err.message : 'Could not save Google Drive scope setting.')
    } finally {
      if (epoch === authEpochRef.current && gen === dataGenRef.current) {
        setSavingSetting(false)
      }
    }
  }

  async function handleReconnect() {
    const epoch = authEpochRef.current
    setReconnecting(true)
    setMessage(null)
    setError(null)
    try {
      const res = await requestAuthUrl({ include_readonly: allowReadonly })
      if (epoch !== authEpochRef.current) return
      if (!res?.auth_url || !isValidGoogleOAuthUrl(res.auth_url)) {
        setError('Google Drive OAuth returned an invalid authorization link.')
        return
      }
      navigateToAuthUrl(res.auth_url)
    } catch (err) {
      if (epoch !== authEpochRef.current) return
      setError(
        err instanceof Error
          ? err.message
          : 'Google Drive OAuth is not configured on this server.',
      )
    } finally {
      if (epoch === authEpochRef.current) {
        setReconnecting(false)
      }
    }
  }

  return (
    <section className={css.card} aria-labelledby="settings-gdrive-inbox-drop">
      <div className={css.rowBetween}>
        <h2 id="settings-gdrive-inbox-drop" className={css.cardTitle}>
          Google Drive Inbox-Drop (24/7)
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span
            className={`${css.badge} ${hasReadonlyScope ? css.badgeOk : css.badgeMuted}`}
            data-testid="inbox-drop-scope-badge"
          >
            {scopeLabel}
          </span>
          <span className={`${css.badge} ${status.connected ? css.badgeOk : css.badgeMuted}`}>
            {loading ? 'Checking…' : loadError ? 'Unavailable' : status.connected ? 'Ready' : 'Not connected'}
          </span>
        </div>
      </div>
      <p className={css.cardLead}>
        NamBox checks <code>{status.folder_path}</code> on the server even when your laptop is closed.
        By default, NamBox uses least-privilege <code>drive.file</code> (only files created or shared via
        NamBox, Picker, or Shortcuts). Turn on the optional <code>drive.readonly</code> toggle below if you
        want NamBox to auto-import files you manually upload into <code>{status.folder_path}</code> from
        the Google Drive app.
      </p>

      {loadError ? (
        <div role="alert" className={css.error} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <span>{loadError}</span>
          <button
            type="button"
            className={css.button}
            disabled={loading}
            onClick={() => void fetchStatus()}
          >
            Retry
          </button>
        </div>
      ) : (
        <div className={css.budgetList}>
          {!status.connected ? (
            <div className={css.budgetItem}>
              <div className={css.deviceName}>Connect Google Drive first</div>
              <div className={css.meta}>
                Use Filing connections above to connect Google Drive. Once connected, NamBox automatically creates <code>{status.folder_path}</code> and lets you sync on demand.
              </div>
            </div>
          ) : (
            <div className={css.budgetItem}>
              <div className={css.rowBetween}>
                <div>
                  <div className={css.deviceName}>{status.folder_path}</div>
                  <div className={css.meta}>
                    Last sync: {status.last_sync_at ? formatLocalDateTime(status.last_sync_at) : 'Not synced yet'}
                    {' · '}
                    {status.synced_count} imported
                    {status.pdf_text_extraction_enabled ? ' · PDF text extraction on' : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className={css.button}
                  disabled={syncing}
                  onClick={() => void handleSync()}
                >
                  {syncing ? 'Syncing…' : 'Sync Inbox-Drop now'}
                </button>
              </div>
            </div>
          )}

          <div className={css.budgetItem}>
            <label
              style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: savingSetting ? 'wait' : 'pointer' }}
            >
              <input
                type="checkbox"
                checked={allowReadonly}
                disabled={loading || savingSetting}
                onChange={(e) => void handleToggleReadonly(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <div>
                <div className={css.deviceName}>
                  Allow reading manually uploaded Drive files (<code>drive.readonly</code>, opt-in)
                </div>
                <div className={css.meta}>
                  Default <code>drive.file</code> only sees files created by NamBox or shared via Picker/Shortcuts.
                  Enabling <code>drive.file + drive.readonly</code> lets Inbox-Drop read files manually uploaded in
                  Google Drive into <code>{status.folder_path}</code> without granting write or delete access to
                  your other Drive files.
                </div>
              </div>
            </label>
          </div>

          {needsReconnect ? (
            <div className={css.budgetItem} data-testid="inbox-drop-reconnect-callout">
              <div className={css.rowBetween} style={{ gap: 10 }}>
                <div>
                  <div className={css.deviceName}>Reconnect required to apply Google Drive scope</div>
                  <div className={css.meta}>
                    {allowReadonly
                      ? `Your current token has drive.file only. Reconnect to grant drive.file + drive.readonly for ${status.folder_path}.`
                      : 'Your current token still includes drive.readonly. Reconnect to revert to least-privilege drive.file only.'}
                  </div>
                </div>
                <button
                  type="button"
                  className={css.button}
                  disabled={reconnecting || savingSetting}
                  onClick={() => void handleReconnect()}
                >
                  {reconnecting ? 'Opening…' : 'Reconnect Google Drive to apply scope'}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {message ? (
        <p role="status" className={css.successNote}>
          {message}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className={css.error}>
          {error}
        </p>
      ) : null}
    </section>
  )
}
