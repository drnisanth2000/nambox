import { useEffect, useState } from 'react'
import {
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser'
import { renderQrSvgDataUri } from '../../ui/qrSvg'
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
  has_password_auth?: boolean
  has_credentials?: boolean
}

type AuthMethod = 'passkey' | 'password'

function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean((window as { namboxDesktop?: { isDesktop?: boolean } }).namboxDesktop?.isDesktop)
}

const DEFAULT_WEBAUTHN: PasskeyBrowserAdapter = {
  startRegistration: (opts) => startRegistration(opts),
  startAuthentication: (opts) => startAuthentication(opts),
}

export function Login({ onSignedIn, fetchImpl = fetch, webauthn = DEFAULT_WEBAUTHN }: LoginProps) {
  const [status, setStatus] = useState<'loading' | 'signin' | 'bootstrap' | 'error'>('loading')
  const [statusCheckAttempt, setStatusCheckAttempt] = useState(0)
  const [method, setMethod] = useState<AuthMethod>(() => (isDesktopShell() ? 'password' : 'passkey'))
  const [hasPasskeys, setHasPasskeys] = useState(false)
  const [hasPasswordAuth, setHasPasswordAuth] = useState(false)
  const [deviceName, setDeviceName] = useState(() => (isDesktopShell() ? 'NamBox Desktop' : 'This Mac'))
  const [bootstrapToken, setBootstrapToken] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [setupChallenge, setSetupChallenge] = useState<{ challengeId: string; totpSecret: string; otpauthUri: string } | null>(null)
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
        const pwActive = Boolean(data.has_password_auth)
        setHasPasskeys(data.has_passkeys)
        setHasPasswordAuth(pwActive)
        const hasAny = data.has_credentials ?? (data.has_passkeys || pwActive)
        if (hasAny) {
          if (pwActive && !data.has_passkeys) setMethod('password')
          else if (data.has_passkeys && !pwActive) setMethod('passkey')
        }
        setStatus(hasAny ? 'signin' : 'bootstrap')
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

  function switchMethod(next: AuthMethod) {
    if (busy || next === method) return
    setMethod(next)
    setError(null)
    setPassword('')
    setTotpCode('')
    setSetupChallenge(null)
  }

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

  async function handlePasswordSignIn() {
    const code = totpCode.replace(/\s+/g, '')
    if (!email.trim() || !password || !/^\d{6}$/.test(code)) {
      setError('Enter your email, password, and a 6-digit authenticator code.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await postJson('/api/v1/auth/password/login', {
        email: email.trim(),
        password,
        totpCode: code,
      })
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sign-in failed. Check your email, password, and code.')
    } finally {
      setBusy(false)
    }
  }

  async function handlePasswordSetupBegin() {
    const token = bootstrapToken.trim()
    if (!token) {
      setError('Enter the one-time setup token from your server.')
      return
    }
    if (!email.trim() || password.length < 12) {
      setError('Enter a valid email and a password of at least 12 characters.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await postJson<{ challengeId: string; totpSecret: string; otpauthUri: string }>(
        '/api/v1/auth/password/setup/begin',
        {
          email: email.trim(),
          password,
          deviceName: deviceName.trim() || 'NamBox Desktop',
          bootstrapToken: token,
        },
      )
      setSetupChallenge(result)
      setTotpCode('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start desktop sign-in setup.')
    } finally {
      setBusy(false)
    }
  }

  async function handlePasswordSetupFinish() {
    if (!setupChallenge) return
    const code = totpCode.replace(/\s+/g, '')
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code shown in your authenticator app.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await postJson('/api/v1/auth/password/setup/finish', {
        challengeId: setupChallenge.challengeId,
        totpCode: code,
        bootstrapToken: bootstrapToken.trim(),
      })
      onSignedIn()
    } catch (e) {
      // Server burns the setup challenge on any failed attempt; reset so user can generate a fresh one.
      setSetupChallenge(null)
      setTotpCode('')
      const msg = e instanceof Error ? e.message : 'Authenticator code did not match.'
      setError(`${msg} Please start setup again to get a fresh key.`)
    } finally {
      setBusy(false)
    }
  }

  const showMethodSwitch = status === 'signin' || status === 'bootstrap'

  return (
    <div className={css.wrap}>
      <section className={css.card} aria-label="NamBox sign-in">
        <p className={css.eyebrow}>NAMBOX</p>
        <h1 className={css.title}>
          {status === 'bootstrap'
            ? (method === 'passkey' ? 'Set up your passkey' : 'Set up desktop sign-in')
            : 'Sign in to NamBox'}
        </h1>
        <p className={css.lead}>
          {method === 'password'
            ? 'Use your email, password, and 6-digit authenticator app code.'
            : (status === 'bootstrap'
              ? 'Register Touch ID, Face ID, or a security key on this device to protect your mailbox.'
              : 'Use Touch ID, Face ID, or your security key to open your inbox.')}
        </p>

        {showMethodSwitch ? (
          <div className={css.tabs} role="tablist" aria-label="Sign-in method">
            <button
              type="button"
              role="tab"
              aria-selected={method === 'passkey'}
              disabled={busy}
              className={`${css.tab} ${method === 'passkey' ? css.tabActive : ''}`}
              onClick={() => switchMethod('passkey')}
            >
              Passkey
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={method === 'password'}
              disabled={busy}
              className={`${css.tab} ${method === 'password' ? css.tabActive : ''}`}
              onClick={() => switchMethod('password')}
            >
              Email &amp; code
            </button>
          </div>
        ) : null}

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
        ) : method === 'password' && status === 'bootstrap' ? (
          setupChallenge ? (
            <form onSubmit={(e) => { e.preventDefault(); void handlePasswordSetupFinish() }}>
              <div className={css.secretBox}>
                <p className={css.label}>Scan with your authenticator app</p>
                {(() => {
                  try {
                    const qr = renderQrSvgDataUri(setupChallenge.otpauthUri)
                    return (
                      <div style={{ display: 'flex', justifyContent: 'center', margin: '10px 0' }}>
                        <svg
                          role="img"
                          aria-label="Authenticator QR code"
                          viewBox={qr.viewBox}
                          width={180}
                          height={180}
                          style={{ background: '#FFFFFF', borderRadius: 10, border: '1px solid #DCE5F2', padding: 4 }}
                        >
                          <rect width={qr.size} height={qr.size} fill="#FFFFFF" />
                          <path d={qr.path} fill="#111827" />
                        </svg>
                      </div>
                    )
                  } catch {
                    return null
                  }
                })()}
                <p className={css.label}>Or enter this manual key (no spaces)</p>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <code className={css.secretCode}>{setupChallenge.totpSecret.replace(/\s+/g, '')}</code>
                  <button
                    type="button"
                    className={css.linkButton}
                    onClick={() => {
                      void navigator.clipboard?.writeText(setupChallenge.totpSecret.replace(/\s+/g, ''))
                    }}
                  >
                    Copy key
                  </button>
                </div>
                <p className={css.hint}>Scan the QR code or paste the key into your authenticator app (6 digits, 30-second rotation), then enter the current code below.</p>
              </div>
              <label className={css.field}>
                <span className={css.label}>6-digit authenticator code</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className={css.input}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  disabled={busy}
                  autoComplete="one-time-code"
                  maxLength={6}
                />
              </label>
              <button type="submit" className={css.button} disabled={busy}>
                {busy ? 'Verifying…' : 'Confirm & sign in'}
              </button>
              <button
                type="button"
                className={css.linkButton}
                disabled={busy}
                onClick={() => { setSetupChallenge(null); setTotpCode(''); setError(null) }}
              >
                Start over with a new key
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void handlePasswordSetupBegin() }}>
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
                <span className={css.label}>Email</span>
                <input
                  type="email"
                  className={css.input}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                  autoComplete="username"
                />
              </label>
              <label className={css.field}>
                <span className={css.label}>Password (12+ characters)</span>
                <input
                  type="password"
                  className={css.input}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                  autoComplete="new-password"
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
              <button type="submit" className={css.button} disabled={busy}>
                {busy ? 'Generating key…' : 'Continue to authenticator setup'}
              </button>
            </form>
          )
        ) : method === 'password' ? (
          status === 'signin' && !hasPasswordAuth && hasPasskeys ? (
            <p className={css.lead}>
              Email &amp; code sign-in is not set up on this account yet. Use your passkey to sign in — in-app enrollment from Settings is not added yet.
            </p>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void handlePasswordSignIn() }}>
              <label className={css.field}>
                <span className={css.label}>Email</span>
                <input
                  type="email"
                  className={css.input}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                  autoComplete="username"
                />
              </label>
              <label className={css.field}>
                <span className={css.label}>Password</span>
                <input
                  type="password"
                  className={css.input}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                  autoComplete="current-password"
                />
              </label>
              <label className={css.field}>
                <span className={css.label}>6-digit authenticator code</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className={css.input}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  disabled={busy}
                  autoComplete="one-time-code"
                  maxLength={6}
                />
              </label>
              <button type="submit" className={css.button} disabled={busy}>
                {busy ? 'Signing in…' : 'Sign in with email & code'}
              </button>
            </form>
          )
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
