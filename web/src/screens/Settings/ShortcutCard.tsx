// Staging QA (#11): iPhone Quick Capture Shortcut token management and setup instructions in Settings.
import { useEffect, useState } from 'react'
import {
  listCaptureTokens,
  mintCaptureToken,
  revokeCaptureToken,
  type AppleShortcutSetup,
  type MintedCaptureToken,
  type PublicCaptureToken,
} from '../../api/capture'
import css from './Settings.module.css'

function formatDate(iso: string): string {
  return iso.slice(0, 10)
}

export function ShortcutCard() {
  const [tokens, setTokens] = useState<PublicCaptureToken[]>([])
  const [setup, setSetup] = useState<AppleShortcutSetup | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [label, setLabel] = useState('My iPhone')
  const [minting, setMinting] = useState(false)
  const [minted, setMinted] = useState<MintedCaptureToken | null>(null)
  const [copiedToken, setCopiedToken] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [showInstructions, setShowInstructions] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function reloadTokens() {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await listCaptureTokens()
      if (Array.isArray(res?.tokens)) setTokens(res.tokens)
      if (res?.shortcut_setup) setSetup(res.shortcut_setup)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load Shortcut tokens.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError(null)
    void listCaptureTokens()
      .then((res) => {
        if (!active) return
        if (Array.isArray(res?.tokens)) setTokens(res.tokens)
        if (res?.shortcut_setup) setSetup(res.shortcut_setup)
      })
      .catch((err) => {
        if (!active) return
        setLoadError(err instanceof Error ? err.message : 'Could not load Shortcut tokens.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  async function handleMint(e: React.FormEvent) {
    e.preventDefault()
    if (minting) return
    const cleanLabel = label.trim()
    if (!cleanLabel) {
      setError('Enter a name for this Shortcut token.')
      return
    }
    setMinting(true)
    setError(null)
    setCopiedToken(false)
    try {
      const created = await mintCaptureToken(cleanLabel, 90)
      setMinted(created)
      setSetup(created.shortcut_setup)
      setTokens((prev) => [created, ...prev])
      setShowInstructions(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create Shortcut token.')
    } finally {
      setMinting(false)
    }
  }

  async function handleCopyToken() {
    if (!minted) return
    try {
      await navigator.clipboard.writeText(minted.token)
      setCopiedToken(true)
    } catch {
      setError('Could not copy to clipboard — please select and copy the token manually.')
    }
  }

  async function handleRevoke(tokenId: string) {
    setRevokingId(tokenId)
    setError(null)
    try {
      const res = await revokeCaptureToken(tokenId)
      setTokens((prev) =>
        prev.map((t) => (t.id === tokenId ? { ...t, active: false, revoked_at: res.revoked_at } : t)),
      )
      if (minted?.id === tokenId) setMinted(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke Shortcut token.')
    } finally {
      setRevokingId(null)
    }
  }

  const activeCount = tokens.filter((t) => t.active).length

  return (
    <section className={css.card} aria-labelledby="settings-iphone-shortcut">
      <div className={css.rowBetween}>
        <h2 id="settings-iphone-shortcut" className={css.cardTitle}>
          iPhone Quick Capture Shortcut
        </h2>
        <span className={`${css.badge} ${activeCount > 0 ? css.badgeOk : css.badgeMuted}`}>
          {loadError ? 'Load error' : `${activeCount} active`}
        </span>
      </div>
      <p className={css.cardLead}>
        Mint a scoped capture-only token for your iPhone Apple Shortcut. Tokens can only add Quick Capture notes and can be revoked anytime.
      </p>

      <form
        className={css.formRow}
        style={{ marginBottom: 12 }}
        onSubmit={(e) => void handleMint(e)}
      >
        <div className={css.field}>
          <label htmlFor="shortcut-token-label" className={css.fieldLabel}>
            Device / Shortcut label
          </label>
          <input
            id="shortcut-token-label"
            type="text"
            className={css.input}
            placeholder="My iPhone"
            maxLength={60}
            value={label}
            disabled={minting}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <div className={css.formActions}>
          <button
            type="submit"
            className={`${css.button} ${css.primaryButton}`}
            disabled={minting}
          >
            {minting ? 'Creating…' : 'Create Shortcut token'}
          </button>
        </div>
      </form>

      {minted ? (
        <div className={css.confirmBar} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginBottom: 12 }}>
          <div role="status" className={css.meta}>
            One-time Bearer token for <strong>{minted.label}</strong> (shown once — copy into Apple Shortcuts now):
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <code data-testid="shortcut-token-value" className={css.codeBox}>
              {minted.token}
            </code>
            <button type="button" className={css.button} onClick={() => void handleCopyToken()}>
              {copiedToken ? 'Copied' : 'Copy token'}
            </button>
            <button
              type="button"
              className={css.ghostButton}
              onClick={() => {
                setMinted(null)
                setCopiedToken(false)
              }}
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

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
            onClick={() => void reloadTokens()}
          >
            Retry
          </button>
        </div>
      ) : tokens.length === 0 ? (
        <p className={css.meta}>No Shortcut tokens created yet.</p>
      ) : (
        <ul className={css.deviceList} aria-label="Shortcut tokens">
          {tokens.map((tok) => (
            <li key={tok.id} className={css.deviceItem}>
              <div className={css.rowBetween}>
                <div>
                  <div className={css.deviceName}>{tok.label}</div>
                  <div className={css.meta}>
                    Created {formatDate(tok.created_at)} · Expires {formatDate(tok.expires_at)}
                    {tok.last_used_at ? ` · Last used ${formatDate(tok.last_used_at)}` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={`${css.badge} ${tok.active ? css.badgeOk : css.badgeMuted}`}>
                    {tok.active ? 'Active' : 'Revoked'}
                  </span>
                  {tok.active ? (
                    <button
                      type="button"
                      className={`${css.button} ${css.dangerButton}`}
                      disabled={revokingId === tok.id}
                      onClick={() => void handleRevoke(tok.id)}
                    >
                      {revokingId === tok.id ? 'Revoking…' : 'Revoke'}
                    </button>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div style={{ marginTop: 12 }}>
        <button
          type="button"
          className={css.ghostButton}
          onClick={() => setShowInstructions((prev) => !prev)}
        >
          {showInstructions ? 'Hide Apple Shortcut setup steps' : 'Show Apple Shortcut setup steps'}
        </button>
        {showInstructions ? (
          <div className={css.budgetItem} style={{ marginTop: 8 }}>
            <div className={css.meta} style={{ marginBottom: 6 }}>
              <strong>Endpoint:</strong>{' '}
              <code className={css.mono}>{setup?.endpoint ?? '/api/v1/capture'}</code> ({setup?.method ?? 'POST'})
            </div>
            <ol className={css.stepsList}>
              {(setup?.steps ?? [
                'Open Apple Shortcuts on iPhone and create a new Shortcut.',
                'Add "Ask for Input" (Text) or receive Share Sheet text.',
                'Add "Get Contents of URL" → POST to your NamBox /api/v1/capture endpoint.',
                'Set Header Authorization: Bearer <your token> and Content-Type: application/json.',
                'Send JSON body { "text": "<Shortcut Input>", "source": "iphone_shortcut" }.',
              ]).map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className={css.error}>
          {error}
        </p>
      ) : null}
    </section>
  )
}
