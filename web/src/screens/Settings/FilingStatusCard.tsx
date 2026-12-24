// Staging QA (#8): High-level Google Drive & Mac Helper filing connection status in Settings.
// Per-email PDF filing folder selection lives in Inbox Step 2, not Settings.
import { useEffect, useMemo, useState } from 'react'
import { createFilingApi, type FilingStatusResponse } from '../../api/filing'
import css from './Settings.module.css'

export interface FilingStatusCardProps {
  /** Fallback Mac availability derived from active paired devices when /filing/status is unavailable. */
  hasActiveMacDevice?: boolean
}

export function FilingStatusCard({ hasActiveMacDevice }: FilingStatusCardProps) {
  const filingApi = useMemo(() => createFilingApi(), [])
  const [status, setStatus] = useState<FilingStatusResponse | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void filingApi.getStatus()
      .then((res) => {
        if (active && res && typeof res === 'object' && res.gdrive && res.mac) {
          setStatus(res)
        }
      })
      .catch(() => {
        // Gracefully fall back to paired device status in standalone/offline mode.
      })
    return () => {
      active = false
    }
  }, [filingApi])

  async function handleConnectDrive() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const res = await filingApi.createDriveAuthUrl()
      if (res.auth_url) {
        window.location.assign(res.auth_url)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Drive OAuth is not configured on this server.')
    } finally {
      setBusy(false)
    }
  }

  async function handleDisconnectDrive() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await filingApi.disconnectDrive()
      setStatus((prev) =>
        prev
          ? { ...prev, gdrive: { ...prev.gdrive, connected: false } }
          : { gdrive: { connected: false, scope: 'drive.file', root_folder_name: 'NamBox' }, mac: { available: Boolean(hasActiveMacDevice) } },
      )
      setMessage('Google Drive disconnected.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not disconnect Google Drive.')
    } finally {
      setBusy(false)
    }
  }

  const driveConnected = status?.gdrive?.connected ?? false
  const macAvailable = status?.mac ? status.mac.available : Boolean(hasActiveMacDevice)

  return (
    <section className={css.card} aria-labelledby="settings-filing-status">
      <h2 id="settings-filing-status" className={css.cardTitle}>
        Filing connections
      </h2>
      <p className={css.cardLead}>
        Choose per-email folders (Google Drive, Mac, or Both) inside the Inbox action panel when an email has attachments.
      </p>

      <div className={css.budgetList}>
        <div className={css.budgetItem}>
          <div className={css.rowBetween}>
            <div>
              <div className={css.deviceName}>Google Drive</div>
              <div className={css.meta}>
                {driveConnected
                  ? `Connected · Root folder: ${status?.gdrive.root_folder_name || 'NamBox'}`
                  : 'Not connected · Connect to file attachments into India FY folders'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`${css.badge} ${driveConnected ? css.badgeOk : css.badgeMuted}`}>
                {driveConnected ? 'Connected' : 'Not connected'}
              </span>
              {driveConnected ? (
                <button
                  type="button"
                  className={`${css.button} ${css.dangerButton}`}
                  disabled={busy}
                  onClick={() => void handleDisconnectDrive()}
                >
                  Disconnect
                </button>
              ) : (
                <button
                  type="button"
                  className={css.button}
                  disabled={busy}
                  onClick={() => void handleConnectDrive()}
                >
                  Connect
                </button>
              )}
            </div>
          </div>
        </div>

        <div className={css.budgetItem}>
          <div className={css.rowBetween}>
            <div>
              <div className={css.deviceName}>Mac Helper</div>
              <div className={css.meta}>
                {macAvailable
                  ? 'Paired Mac helper is available for local folder filing.'
                  : 'No active Mac helper paired yet — pair a Mac under Paired devices.'}
              </div>
            </div>
            <span className={`${css.badge} ${macAvailable ? css.badgeOk : css.badgeMuted}`}>
              {macAvailable ? 'Available' : 'Not paired'}
            </span>
          </div>
        </div>
      </div>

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
