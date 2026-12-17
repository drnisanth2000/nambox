import { useEffect, useState } from 'react'
import {
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser'
import css from './Login.module.css'

export interface PasskeyBrowserAdapter {
  startRegistration(opts: { optionsJSON: PublicKeyCredentialCreationOptionsJSON }): Promise<RegistrationResponseJSON>
  startAuthentication(opts: { optionsJSON: PublicKeyCredentialRequestOptionsJSON }): Promise<AuthenticationResponseJSON>
}

export interface LoginProps {
  onSignedIn: () => void
  fetchImpl?: typeof fetch
  webauthn?: PasskeyBrowserAdapter
}

interface AuthStatusResponse {
  authenticated: boolean
  has_passkeys: boolean
}

const DEFAULT_WEBAUTHN: PasskeyBrowserAdapter = {
  startRegistration: (opts) => startRegistration(opts),
  startAuthentication: (opts) => startAuthentication(opts),
}

export function Login({ onSignedIn, fetchImpl = fetch, webauthn = DEFAULT_WEBAUTHN }: LoginProps) {
  const [status, setStatus] = useState<'loading' | 'signin' | 'bootstrap' | 'error'>('loading')
  const [statusCheckAttempt, setStatusCheckAttempt] = useState(0)
  const [deviceName, setDeviceName] = useState('This Mac')
  const [bootstrapToken, setBootstrapToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setStatus('loading')
    setError(null)
    fetchImpl('/api/v1/auth/status', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Could not check sign-in status.')
        const data = (await res.json()) as AuthStatusResponse
        if (!active) return
        if (data.authenticated) {
          onSignedIn()
          return
        }
        setStatus(data.has_passkeys ? 'signin' : 'bootstrap')
      })
      .catch(() => {
        if (!active) return
        setError('Could not reach NamBox. Check your connection and try again.')
        setStatus('error')
      })
    return () => {
      active = false
    }
  }, [fetchImpl, onSignedIn, statusCheckAttempt])

  async function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetchImpl(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      let msg = 'Sign-in did not succeed. Please try again.'
      try {
        const err = (await res.json()) as { message?: string }
        if (typeof err.message === 'string' && err.message) msg = err.message
      } catch {
        // Ignore non-JSON error bodies.
      }
      throw new Error(msg)
    }
    return (await res.json()) as T
  }

  async function handleSignIn() {
    setBusy(true)
    setError(null)
    try {
      const { challengeId, options } = await postJson<{
        challengeId: string
        options: PublicKeyCredentialRequestOptionsJSON
      }>('/api/v1/auth/login/options', {})
      const response = await webauthn.startAuthentication({ optionsJSON: options })
      await postJson('/api/v1/auth/login/verify', { challengeId, response })
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Passkey sign-in was cancelled or failed.')
    } finally {
      setBusy(false)
    }
  }

  async function handleRegister() {
    const token = bootstrapToken.trim()
    if (!token) {
      setError('Enter the one-time setup token from your server.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const { challengeId, options } = await postJson<{
        challengeId: string
        options: PublicKeyCredentialCreationOptionsJSON
      }>('/api/v1/auth/register/options', { bootstrapToken: token })
      const response = await webauthn.startRegistration({ optionsJSON: options })
      await postJson('/api/v1/auth/register/verify', {
        challengeId,
        response,
        deviceName: deviceName.trim() || 'This device',
        bootstrapToken: token,
      })
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Passkey setup was cancelled or failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.wrap}>
      <section className={css.card} aria-label="NamBox sign-in">
        <p className={css.eyebrow}>NAMBOX</p>
        <h1 className={css.title}>
          {status === 'bootstrap' ? 'Set up your passkey' : 'Sign in to NamBox'}
        </h1>
        <p className={css.lead}>
          {status === 'bootstrap'
            ? 'Register Touch ID, Face ID, or a security key on this device to protect your mailbox.'
            : 'Use Touch ID, Face ID, or your security key to open your inbox.'}
        </p>

        {error ? (
          <p role="alert" className={css.error}>
            {error}
          </p>
        ) : null}

        {status === 'loading' ? (
          <p className={css.lead}>Checking session…</p>
        ) : status === 'error' ? (
          <button
            type="button"
            className={css.button}
            onClick={() => setStatusCheckAttempt((n) => n + 1)}
          >
            Retry connection
          </button>
        ) : status === 'bootstrap' ? (
          <>
            <label className={css.field}>
              <span className={css.label}>Setup token</span>
              <input
                type="password"
                className={css.input}
                value={bootstrapToken}
                onChange={(e) => setBootstrapToken(e.target.value)}
                disabled={busy}
                autoComplete="one-time-code"
              />
            </label>
            <label className={css.field}>
              <span className={css.label}>Device name</span>
              <input
                type="text"
                className={css.input}
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                disabled={busy}
                maxLength={120}
              />
            </label>
            <button type="button" className={css.button} disabled={busy} onClick={() => void handleRegister()}>
              {busy ? 'Waiting for passkey…' : 'Set up passkey'}
            </button>
          </>
        ) : (
          <button type="button" className={css.button} disabled={busy} onClick={() => void handleSignIn()}>
            {busy ? 'Waiting for passkey…' : 'Sign in with passkey'}
          </button>
        )}
      </section>
    </div>
  )
}
