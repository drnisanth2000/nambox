// Staging QA (#3): Per-workspace verified Send-As email addresses in Settings.
import { useCallback, useEffect, useState } from 'react'
import { fetchSendAsSettings, saveSendAsSettings, type SendAsIdentityInput } from '../../api/settings'
import type { VerifiedSendAsIdentity } from '../../api/workflows'
import css from './Settings.module.css'

export interface SendAsCardProps {
  workspaceNames?: readonly string[]
}

const DEFAULT_WORKSPACE_OPTIONS = ['Clinic', 'Company', 'Personal'] as const

function isValidEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim())
}

export function SendAsCard({ workspaceNames }: SendAsCardProps) {
  const workspaceOptions = workspaceNames && workspaceNames.length > 0
    ? [...new Set([...workspaceNames, ...DEFAULT_WORKSPACE_OPTIONS])]
    : [...DEFAULT_WORKSPACE_OPTIONS]

  const [identities, setIdentities] = useState<VerifiedSendAsIdentity[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)

  const [workspace, setWorkspace] = useState<string>(workspaceOptions[0] ?? 'Clinic')
  const [address, setAddress] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [editingIndex, setEditingIndex] = useState<number | null>(null)

  const loadIdentities = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const list = await fetchSendAsSettings()
      setIdentities(Array.isArray(list) ? list : [])
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load Send-As addresses.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError(null)
    void fetchSendAsSettings()
      .then((list) => {
        if (!active) return
        setIdentities(Array.isArray(list) ? list : [])
      })
      .catch((err) => {
        if (!active) return
        setLoadError(err instanceof Error ? err.message : 'Could not load Send-As addresses.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  function resetForm() {
    setAddress('')
    setDisplayName('')
    setEditingIndex(null)
  }

  async function persistList(nextList: SendAsIdentityInput[], successMsg: string) {
    if (loadError) return
    setSaving(true)
    setError(null)
    setStatus(null)
    try {
      const saved = await saveSendAsSettings(nextList)
      setIdentities(saved)
      setStatus(successMsg)
      resetForm()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save Send-As addresses.')
    } finally {
      setSaving(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (loadError) return
    setError(null)
    setStatus(null)
    const ws = workspace.trim()
    const addr = address.trim().toLowerCase()
    const label = displayName.trim()
    if (!ws) {
      setError('Select or enter a workspace name.')
      return
    }
    if (!isValidEmail(addr)) {
      setError('Enter a valid verified email address.')
      return
    }
    const next: SendAsIdentityInput[] = identities.map((item) => ({
      workspace: item.workspace,
      address: item.address,
      display_name: item.display_name,
    }))
    const entry: SendAsIdentityInput = {
      workspace: ws,
      address: addr,
      ...(label ? { display_name: label } : {}),
    }
    if (editingIndex !== null && editingIndex >= 0 && editingIndex < next.length) {
      next[editingIndex] = entry
      await persistList(next, `Updated Send-As address for ${ws}.`)
    } else {
      next.push(entry)
      await persistList(next, `Added Send-As address for ${ws}.`)
    }
  }

  function startEdit(index: number) {
    const item = identities[index]
    if (!item) return
    setEditingIndex(index)
    setWorkspace(item.workspace)
    setAddress(item.address)
    setDisplayName(item.display_name)
    setError(null)
    setStatus(null)
  }

  async function handleRemove(index: number) {
    if (loadError) return
    const item = identities[index]
    if (!item) return
    const next: SendAsIdentityInput[] = identities
      .filter((_, i) => i !== index)
      .map((x) => ({
        workspace: x.workspace,
        address: x.address,
        display_name: x.display_name,
      }))
    await persistList(next, `Removed ${item.address} from ${item.workspace}.`)
  }

  const mutationsDisabled = saving || loading || loadError !== null

  return (
    <section className={css.card} aria-labelledby="settings-send-as">
      <div className={css.rowBetween}>
        <h2 id="settings-send-as" className={css.cardTitle}>
          Send-As addresses
        </h2>
        <span className={`${css.badge} ${identities.length > 0 ? css.badgeOk : css.badgeMuted}`}>
          {loadError ? 'Load error' : `${identities.length} configured`}
        </span>
      </div>
      <p className={css.cardLead}>
        Configure verified Gmail Send-As addresses per workspace for Reply and Compose proposals.
      </p>

      {loading ? (
        <p className={css.meta}>Loading…</p>
      ) : loadError ? (
        <div className={css.confirmBar} style={{ marginBottom: 12 }}>
          <p role="alert" className={css.error} style={{ margin: 0, flex: 1 }}>
            {loadError}
          </p>
          <button
            type="button"
            className={css.button}
            onClick={() => void loadIdentities()}
          >
            Retry
          </button>
        </div>
      ) : identities.length === 0 ? (
        <p className={css.meta}>
          No verified Send-As addresses configured yet. Add one per workspace below to enable Reply and Compose.
        </p>
      ) : (
        <ul className={css.deviceList} aria-label="Configured Send-As addresses" style={{ marginBottom: 14 }}>
          {identities.map((item, index) => (
            <li key={`${item.workspace}-${item.address}`} className={css.deviceItem}>
              <div className={css.rowBetween}>
                <div>
                  <div className={css.deviceName}>
                    <strong>{item.workspace}</strong> · {item.address}
                  </div>
                  <div className={css.meta}>{item.display_name}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className={css.button}
                    disabled={mutationsDisabled}
                    onClick={() => startEdit(index)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className={`${css.button} ${css.dangerButton}`}
                    disabled={mutationsDisabled}
                    onClick={() => void handleRemove(index)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <form className={css.formStack} onSubmit={(e) => void handleSubmit(e)}>
        <div className={css.formRow}>
          <div className={css.field}>
            <label htmlFor="send-as-workspace" className={css.fieldLabel}>
              Workspace
            </label>
            <select
              id="send-as-workspace"
              className={css.input}
              value={workspace}
              disabled={mutationsDisabled}
              onChange={(e) => setWorkspace(e.target.value)}
            >
              {workspaceOptions.map((ws) => (
                <option key={ws} value={ws}>
                  {ws}
                </option>
              ))}
            </select>
          </div>
          <div className={css.field}>
            <label htmlFor="send-as-address" className={css.fieldLabel}>
              Verified email address
            </label>
            <input
              id="send-as-address"
              type="email"
              className={css.input}
              placeholder="desk@clinic.example.test"
              value={address}
              disabled={mutationsDisabled}
              onChange={(e) => setAddress(e.target.value)}
            />
          </div>
        </div>
        <div className={css.formRow}>
          <div className={css.field}>
            <label htmlFor="send-as-display-name" className={css.fieldLabel}>
              Display name (optional)
            </label>
            <input
              id="send-as-display-name"
              type="text"
              className={css.input}
              placeholder="Clinic Desk"
              maxLength={80}
              value={displayName}
              disabled={mutationsDisabled}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className={css.formActions}>
            <button
              type="submit"
              className={`${css.button} ${css.primaryButton}`}
              disabled={mutationsDisabled}
            >
              {saving ? 'Saving…' : editingIndex !== null ? 'Update address' : 'Add address'}
            </button>
            {editingIndex !== null ? (
              <button
                type="button"
                className={css.ghostButton}
                disabled={saving}
                onClick={resetForm}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </div>
      </form>

      {status ? (
        <p role="status" className={css.successNote}>
          {status}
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
