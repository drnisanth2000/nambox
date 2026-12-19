// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Login, type PasskeyBrowserAdapter } from './Login'

afterEach(cleanup)

describe('Login (A5)', () => {
  it('signs in with a passkey when passkeys already exist', async () => {
    const onSignedIn = vi.fn()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/auth/status') {
        return new Response(JSON.stringify({ authenticated: false, has_passkeys: true }), { status: 200 })
      }
      if (url === '/api/v1/auth/login/options') {
        return new Response(JSON.stringify({ challengeId: 'ch-1', options: { challenge: 'abc', rpId: 'nambox.example.test' } }), { status: 200 })
      }
      if (url === '/api/v1/auth/login/verify') {
        return new Response(JSON.stringify({ session: { id: 's-1' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    const webauthn: PasskeyBrowserAdapter = {
      startRegistration: vi.fn(),
      startAuthentication: vi.fn(async () => ({ id: 'cred-1', rawId: 'cred-1', type: 'public-key' as const, clientExtensionResults: {}, response: { authenticatorData: '', clientDataJSON: '', signature: '' } })),
    }

    render(<Login onSignedIn={onSignedIn} fetchImpl={fetchMock} webauthn={webauthn} />)
    const btn = await screen.findByRole('button', { name: 'Sign in with passkey' })
    fireEvent.click(btn)

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1)
  })

  it('registers the first passkey during bootstrap when no passkeys exist', async () => {
    const onSignedIn = vi.fn()
    const postedBodies: Record<string, unknown>[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.body) postedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (url === '/api/v1/auth/status') {
        return new Response(JSON.stringify({ authenticated: false, has_passkeys: false }), { status: 200 })
      }
      if (url === '/api/v1/auth/register/options') {
        return new Response(JSON.stringify({ challengeId: 'ch-2', options: { challenge: 'xyz', rp: { name: 'NamBox', id: 'nambox.example.test' }, user: { id: 'u', name: 'owner', displayName: 'owner' }, pubKeyCredParams: [] } }), { status: 200 })
      }
      if (url === '/api/v1/auth/register/verify') {
        return new Response(JSON.stringify({ device: { id: 'd-1' }, session: { id: 's-2' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    const webauthn: PasskeyBrowserAdapter = {
      startRegistration: vi.fn(async () => ({ id: 'cred-2', rawId: 'cred-2', type: 'public-key' as const, clientExtensionResults: {}, response: { attestationObject: '', clientDataJSON: '' } })),
      startAuthentication: vi.fn(),
    }

    render(<Login onSignedIn={onSignedIn} fetchImpl={fetchMock} webauthn={webauthn} />)
    const tokenInput = await screen.findByLabelText('Setup token')
    const btn = await screen.findByRole('button', { name: 'Set up passkey' })

    // Submitting without a setup token shows a clear error and does not call the server.
    fireEvent.click(btn)
    expect((await screen.findByRole('alert')).textContent).toMatch(/setup token/i)
    expect(webauthn.startRegistration).not.toHaveBeenCalled()

    fireEvent.change(tokenInput, { target: { value: 'synthetic-bootstrap-token' } })
    fireEvent.click(btn)

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(webauthn.startRegistration).toHaveBeenCalledTimes(1)
    expect(postedBodies[0]).toEqual({ bootstrapToken: 'synthetic-bootstrap-token' })
    expect(postedBodies[1]).toMatchObject({ bootstrapToken: 'synthetic-bootstrap-token', challengeId: 'ch-2' })
  })

  it('signs in with email, password, and 6-digit authenticator code (auto-selected on desktop)', async () => {
    const onSignedIn = vi.fn()
    const posted: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.body) posted.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      if (url === '/api/v1/auth/status') {
        return new Response(JSON.stringify({ authenticated: false, has_passkeys: true, has_password_auth: true }), { status: 200 })
      }
      if (url === '/api/v1/auth/password/login') {
        return new Response(JSON.stringify({ session: { id: 's-pw-1' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    ;(window as unknown as { namboxDesktop?: { isDesktop: boolean } }).namboxDesktop = { isDesktop: true }
    try {
      render(<Login onSignedIn={onSignedIn} fetchImpl={fetchMock} />)
      const emailInput = await screen.findByLabelText('Email')
      const pwInput = screen.getByLabelText('Password')
      const codeInput = screen.getByLabelText('6-digit authenticator code')
      fireEvent.change(emailInput, { target: { value: 'owner@example.test' } })
      fireEvent.change(pwInput, { target: { value: 'SyntheticPassword!9' } })
      fireEvent.change(codeInput, { target: { value: '287082' } })
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with email & code' }))

      await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
      expect(posted[0]).toEqual({
        url: '/api/v1/auth/password/login',
        body: { email: 'owner@example.test', password: 'SyntheticPassword!9', totpCode: '287082' },
      })
    } finally {
      delete (window as unknown as { namboxDesktop?: unknown }).namboxDesktop
    }
  })
})
