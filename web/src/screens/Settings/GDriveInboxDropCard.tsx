// W2-D7: Google Drive Inbox-Drop (24/7) Settings card.
// Shows the `NamBox/Inbox-Drop` folder, last sync time, 1-click Sync button,
// and a calm "Connect Google Drive first" state when disconnected.
import { useEffect, useState } from 'react'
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

export function GDriveInboxDropCard({
  loadStatus = getInboxDropStatus,
  syncNow = () => syncInboxDropNow(),
}: GDriveInboxDropCardProps) {
  const [status, setStatus] = useState<InboxDropStatus>(DEFAULT_DISCONNECTED_STATUS)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void loadStatus()
      .then((res) => {
        if (active && res && typeof res === 'object') {
          setStatus(res)
        }
      })
      .catch(() => {
        // Stay in calm disconnected state when offline or stand-in API is active.
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [loadStatus])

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
      if (res.imported > 0) {
        setMessage(`Synced ${res.imported} new ${res.imported === 1 ? 'file' : 'files'} from ${res.folder_path}.`)
      } else if (res.scanned === 0) {
        setMessage(`Checked ${res.folder_path} — no files waiting.`)
      } else {
        setMessage(`Checked ${res.folder_path} — all ${res.scanned} files are already imported.`)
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
          {loading ? 'Checking…' : status.connected ? 'Ready' : 'Not connected'}
        </span>
      </div>
      <p className={css.cardLead}>
        Drop receipts, flyers, or notes into <code>{status.folder_path}</code> from your phone or computer — NamBox imports them on the server even when your laptop is closed.
      </p>

      {!status.connected ? (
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
