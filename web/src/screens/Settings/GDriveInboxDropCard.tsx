// W2-D7: Google Drive Inbox-Drop (24/7) Settings card.
// Shows the `NamBox/Inbox-Drop` folder, last sync time, 1-click Sync button,
// a calm "Connect Google Drive first" state when disconnected, accurate sync
// outcome summaries, and a distinct load-error alert with Retry.
import { useCallback, useEffect, useState } from 'react'
import {
  getInboxDropStatus,
  syncInboxDropNow,
  type InboxDropStatus,
  type InboxDropSyncResponse,
} from '../../api/inboxDrop'
import { formatLocalDateTime } from '../../ui/formatTime'
import css from './Settings.module.css'

export interface GDriveInboxDropCardProps {
  /** Optional dependency injection for unit tests. */
  loadStatus?: () => Promise<InboxDropStatus>
  syncNow?: () => Promise<InboxDropSyncResponse>
}

const DEFAULT_DISCONNECTED_STATUS: InboxDropStatus = {
  connected: false,
  folder_path: 'NamBox/Inbox-Drop',
  folder_id: null,
  last_sync_at: null,
  last_sync_result: null,
  synced_count: 0,
  pdf_text_extraction_enabled: false,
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
}: GDriveInboxDropCardProps) {
  const [status, setStatus] = useState<InboxDropStatus>(DEFAULT_DISCONNECTED_STATUS)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const fetchStatus = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await loadStatus()
      if (res && typeof res === 'object') {
        setStatus(res)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not load Google Drive Inbox-Drop status.'
      // Treat 501/not-built calmly as disconnected; surface 500/network errors with Retry.
      if (/not configured|not built|501/i.test(msg)) {
        setStatus(DEFAULT_DISCONNECTED_STATUS)
      } else {
        setLoadError(msg)
      }
    } finally {
      setLoading(false)
    }
  }, [loadStatus])

  useEffect(() => {
    void fetchStatus()
  }, [fetchStatus])

  async function handleSync() {
    setSyncing(true)
    setMessage(null)
    setError(null)
    try {
      const res = await syncNow()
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
      try {
        const fresh = await loadStatus()
        if (fresh && typeof fresh === 'object') {
          setStatus(fresh)
        }
      } catch {
        // Keep optimistic sync state if follow-up status refresh fails transiently.
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sync Google Drive Inbox-Drop.')
    } finally {
      setSyncing(false)
    }
  }

  return (
    <section className={css.card} aria-labelledby="settings-gdrive-inbox-drop">
      <div className={css.rowBetween}>
        <h2 id="settings-gdrive-inbox-drop" className={css.cardTitle}>
          Google Drive Inbox-Drop (24/7)
        </h2>
        <span className={`${css.badge} ${status.connected ? css.badgeOk : css.badgeMuted}`}>
          {loading ? 'Checking…' : loadError ? 'Unavailable' : status.connected ? 'Ready' : 'Not connected'}
        </span>
      </div>
      <p className={css.cardLead}>
        NamBox checks <code>{status.folder_path}</code> on the server even when your laptop is closed. Under NamBox&apos;s least-privilege <code>drive.file</code> scope, sync sees files created or shared via NamBox (and Picker or Shortcut uploads); broader manual Drive-app folder reading requires a future opt-in scope upgrade.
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
      ) : !status.connected ? (
        <div className={css.budgetItem}>
          <div className={css.deviceName}>Connect Google Drive first</div>
          <div className={css.meta}>
            Use Filing connections above to connect Google Drive. Once connected, NamBox automatically creates <code>{status.folder_path}</code> and lets you sync on demand.
          </div>
        </div>
      ) : (
        <div className={css.budgetList}>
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
