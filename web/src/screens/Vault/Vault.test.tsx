// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import type { VaultEnvelopeInput, VaultItemRecord } from '../../api/vault'
import { Vault } from './Vault'
import { createVaultKeySession, VaultDecryptError } from './vaultCrypto'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function unlockEmptyVaultWithConfirmation(passphrase: string) {
  fireEvent.change(screen.getByTestId('vault-passphrase-input'), {
    target: { value: passphrase },
  })
  fireEvent.click(screen.getByTestId('vault-unlock-btn'))
  await waitFor(() => {
    expect(screen.getByTestId('vault-confirm-passphrase-input')).toBeTruthy()
  })
  fireEvent.change(screen.getByTestId('vault-confirm-passphrase-input'), {
    target: { value: passphrase },
  })
  fireEvent.click(screen.getByTestId('vault-unlock-btn'))
  await waitFor(() => {
    expect(screen.getByTestId('vault-unlocked-banner')).toBeTruthy()
  })
}

function makeMockVaultServer() {
  const store = new Map<string, VaultItemRecord>()
  const capturedBodies: string[] = []
  const capturedIdempotencyKeys: string[] = []
  let seq = 1

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    if (rawBody) capturedBodies.push(rawBody)

    if (url.includes('/api/v1/vault/items') && method === 'GET') {
      const items = [...store.values()]
      return new Response(JSON.stringify({ items, total_count: items.length, has_more: false, next_offset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    if (url.endsWith('/api/v1/vault/items') && method === 'POST') {
      const headers = new Headers(init?.headers)
      const idem = headers.get('idempotency-key')
      if (idem) capturedIdempotencyKeys.push(idem)
      const parsed = JSON.parse(rawBody) as { envelope: VaultEnvelopeInput }
      const id = `0190f200-0000-7000-8000-0000000000${String(seq++).padStart(2, '0')}`
      const now = '2026-12-31T12:00:00.000Z'
      const record: VaultItemRecord = {
        id,
        version_id: `ver-${seq}`,
        envelope: {
          ...parsed.envelope,
          category: parsed.envelope.category ?? 'note',
          ciphertext_sha256: `sha-${id}`,
        },
        created_at: now,
        updated_at: now,
      }
      store.set(id, record)
      return new Response(JSON.stringify({ item: record }), {
        status: 201,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    const putMatch = url.match(/\/api\/v1\/vault\/items\/([^/?]+)$/)
    if (putMatch && method === 'PUT') {
      const id = decodeURIComponent(putMatch[1]!)
      const existing = store.get(id)
      if (!existing) {
        return new Response(JSON.stringify({ code: 'not_found', message: 'Not found' }), { status: 404 })
      }
      const parsed = JSON.parse(rawBody) as { envelope: VaultEnvelopeInput }
      const updated: VaultItemRecord = {
        ...existing,
        version_id: `ver-${seq++}`,
        envelope: {
          ...parsed.envelope,
          category: parsed.envelope.category ?? 'note',
          ciphertext_sha256: `sha-upd-${seq}`,
        },
        updated_at: '2026-12-31T12:05:00.000Z',
      }
      store.set(id, updated)
      return new Response(JSON.stringify({ item: updated }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    if (putMatch && method === 'DELETE') {
      const id = decodeURIComponent(putMatch[1]!)
      store.delete(id)
      return new Response(JSON.stringify({ id, deleted: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    if (url.endsWith('/api/v1/vault/export') && method === 'POST') {
      return new Response(
        JSON.stringify({
          item_count: store.size,
          bundle: {
            format: 'nbvault',
            version: 1,
            kdf: 'scrypt',
            kdf_params: { N: 16384, r: 8, p: 1, dkLen: 32 },
            cipher: 'aes-256-gcm',
            salt_b64: 'A'.repeat(44),
            iv_b64: 'A'.repeat(16),
            auth_tag_b64: 'A'.repeat(24),
            ciphertext_b64: 'AAAA',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
      )
    }

    if (url.endsWith('/api/v1/vault/import') && method === 'POST') {
      return new Response(
        JSON.stringify({ imported_count: 1, skipped_count: 0, items: [...store.values()] }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
      )
    }

    return new Response(JSON.stringify({ code: 'not_found', message: 'Not found' }), { status: 404 })
  }

  return { fetchImpl, store, capturedBodies, capturedIdempotencyKeys }
}

describe('V2-28b Web: Zero-Knowledge Encrypted Vault', () => {
  it('vaultCrypto binds AAD (rejecting tampered category), enforces iteration bounds, rejects wrong passphrase, and wipes session', async () => {
    const session = createVaultKeySession('synth-passphrase-2026')
    const env = await session.encrypt(
      { title: 'Synthetic Entry', secret: 'test-vault-value-one', username: 'synth-user' },
      'credential',
      { iterations: 100_000 },
    )
    expect(env.alg).toBe('AES-256-GCM')
    expect(env.kdf).toBe('PBKDF2-SHA256')
    expect(JSON.stringify(env)).not.toContain('test-vault-value-one')
    expect(JSON.stringify(env)).not.toContain('Synthetic Entry')

    const decrypted = await session.decrypt(env)
    expect(decrypted.title).toBe('Synthetic Entry')
    expect(decrypted.secret).toBe('test-vault-value-one')
    expect(decrypted.username).toBe('synth-user')

    // Tampered category fails AES-GCM AAD verification
    await expect(session.decrypt({ ...env, category: 'recovery' })).rejects.toThrow(VaultDecryptError)

    // Out-of-bounds iterations fail immediately before PBKDF2
    await expect(session.decrypt({ ...env, iterations: 50_000_000 })).rejects.toThrow(VaultDecryptError)
    await expect(session.decrypt({ ...env, iterations: 10 })).rejects.toThrow(VaultDecryptError)

    const wrongSession = createVaultKeySession('wrong-passphrase-9999')
    await expect(wrongSession.decrypt(env)).rejects.toThrow(VaultDecryptError)
    wrongSession.wipe()

    session.wipe()
    expect(session.isWiped).toBe(true)
    await expect(session.decrypt(env)).rejects.toThrow(VaultDecryptError)
  })

  it('requires first-time passphrase confirmation on empty vault, encrypts client-side (zero plaintext over wire), copies with 30s auto-clear, and wipes on lock & security events', async () => {
    const server = makeMockVaultServer()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(<Vault fetchImpl={server.fetchImpl} pbkdf2Iterations={100_000} />)

    expect(screen.getByTestId('vault-lock-screen')).toBeTruthy()

    // First-time empty vault: mismatch must fail closed without unlocking
    fireEvent.change(screen.getByTestId('vault-passphrase-input'), {
      target: { value: 'owner-vault-pass-2026' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('vault-confirm-passphrase-input')).toBeTruthy()
    })
    fireEvent.change(screen.getByTestId('vault-confirm-passphrase-input'), {
      target: { value: 'mismatched-pass-9999' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))
    expect(screen.getByTestId('vault-error').textContent).toContain('do not match')
    expect(screen.queryByTestId('vault-unlocked-banner')).toBeNull()

    // Matching confirmation unlocks empty vault
    fireEvent.change(screen.getByTestId('vault-confirm-passphrase-input'), {
      target: { value: 'owner-vault-pass-2026' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('vault-unlocked-banner')).toBeTruthy()
    })

    // Add encrypted item
    fireEvent.click(screen.getByTestId('vault-add-btn'))
    fireEvent.change(screen.getByTestId('vault-item-title'), {
      target: { value: 'Synthetic Clinic Backup Entry' },
    })
    fireEvent.change(screen.getByTestId('vault-item-secret'), {
      target: { value: 'test-vault-value-two' },
    })
    fireEvent.click(screen.getByTestId('vault-save-btn'))

    await waitFor(() => {
      expect(screen.getByText('Synthetic Clinic Backup Entry')).toBeTruthy()
    })

    // Assert zero plaintext was sent over the wire
    const allWire = server.capturedBodies.join('\n')
    expect(allWire).not.toContain('Synthetic Clinic Backup Entry')
    expect(allWire).not.toContain('test-vault-value-two')
    expect(allWire).not.toContain('owner-vault-pass-2026')

    // Secret is masked by default, revealed on toggle
    const itemId = [...server.store.keys()][0]!
    expect(screen.getByTestId(`vault-secret-value-${itemId}`).textContent).toBe('••••••••••••')
    fireEvent.click(screen.getByTestId(`vault-toggle-reveal-${itemId}`))
    expect(screen.getByTestId(`vault-secret-value-${itemId}`).textContent).toBe('test-vault-value-two')

    // Copy triggers sensitive clipboard countdown
    fireEvent.click(screen.getByTestId(`vault-copy-${itemId}`))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('test-vault-value-two')
      expect(screen.getByTestId('vault-clipboard-banner')).toBeTruthy()
    })

    // CF_REAUTH_EVENT deterministically locks & wipes decrypted items + clipboard
    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })
    await waitFor(() => {
      expect(screen.getByTestId('vault-lock-screen')).toBeTruthy()
      expect(screen.queryByText('Synthetic Clinic Backup Entry')).toBeNull()
      expect(writeText).toHaveBeenLastCalledWith('')
    })

    // Unlock non-empty vault directly (no confirmation prompt when items exist) and verify nambox:device-revoked wipes
    fireEvent.change(screen.getByTestId('vault-passphrase-input'), {
      target: { value: 'owner-vault-pass-2026' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))
    await waitFor(() => {
      expect(screen.getByText('Synthetic Clinic Backup Entry')).toBeTruthy()
    })

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:device-revoked'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('vault-lock-screen')).toBeTruthy()
      expect(screen.queryByText('Synthetic Clinic Backup Entry')).toBeNull()
    })
  })

  it('stays locked and discards in-flight listVaultItems when CF_REAUTH_EVENT fires mid-unlock', async () => {
    const seedSession = createVaultKeySession('owner-vault-pass-2026')
    const env = await seedSession.encrypt(
      { title: 'In-Flight Protected Entry', secret: 'test-vault-value-one' },
      'note',
      { iterations: 100_000 },
    )
    seedSession.wipe()

    let resolveFetch!: (res: Response) => void
    const fetchImpl: typeof globalThis.fetch = async () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })

    render(<Vault fetchImpl={fetchImpl} pbkdf2Iterations={100_000} />)

    fireEvent.change(screen.getByTestId('vault-passphrase-input'), {
      target: { value: 'owner-vault-pass-2026' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))

    await waitFor(() => {
      expect(resolveFetch).toBeTypeOf('function')
    })

    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })

    // Resolve the in-flight fetch AND flush microtasks/timers before asserting locked state
    await act(async () => {
      resolveFetch(
        new Response(
          JSON.stringify({
            items: [
              {
                id: '0190f200-0000-7000-8000-000000000099',
                version_id: 'ver-99',
                envelope: { ...env, ciphertext_sha256: 'sha-99' },
                created_at: '2026-12-31T12:00:00.000Z',
                updated_at: '2026-12-31T12:00:00.000Z',
              },
            ],
            total_count: 1,
            has_more: false,
            next_offset: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      await new Promise((r) => setTimeout(r, 25))
    })

    expect(screen.getByTestId('vault-lock-screen')).toBeTruthy()
    expect(screen.queryByTestId('vault-unlocked-banner')).toBeNull()
    expect(screen.queryByText('In-Flight Protected Entry')).toBeNull()
  })

  it('paginates across multiple pages via listAllVaultItems without truncating', async () => {
    const seedSession = createVaultKeySession('owner-vault-pass-2026')
    const envPage1 = await seedSession.encrypt(
      { title: 'Page One Vault Item', secret: 'test-vault-value-one' },
      'note',
      { iterations: 100_000 },
    )
    const envPage2 = await seedSession.encrypt(
      { title: 'Page Two Vault Item', secret: 'test-vault-value-two' },
      'credential',
      { iterations: 100_000 },
    )
    seedSession.wipe()

    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsedUrl = new URL(url, 'http://localhost')
      const offset = Number(parsedUrl.searchParams.get('offset') ?? '0')
      if (offset === 0) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: '0190f200-0000-7000-8000-000000000011',
                version_id: 'ver-11',
                envelope: { ...envPage1, ciphertext_sha256: 'sha-11' },
                created_at: '2026-12-31T12:00:00.000Z',
                updated_at: '2026-12-31T12:00:00.000Z',
              },
            ],
            total_count: 2,
            has_more: true,
            next_offset: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: '0190f200-0000-7000-8000-000000000012',
              version_id: 'ver-12',
              envelope: { ...envPage2, ciphertext_sha256: 'sha-12' },
              created_at: '2026-12-31T12:01:00.000Z',
              updated_at: '2026-12-31T12:01:00.000Z',
            },
          ],
          total_count: 2,
          has_more: false,
          next_offset: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    render(<Vault fetchImpl={fetchImpl} pbkdf2Iterations={100_000} />)

    fireEvent.change(screen.getByTestId('vault-passphrase-input'), {
      target: { value: 'owner-vault-pass-2026' },
    })
    fireEvent.click(screen.getByTestId('vault-unlock-btn'))

    await waitFor(() => {
      expect(screen.getByText('Page One Vault Item')).toBeTruthy()
      expect(screen.getByText('Page Two Vault Item')).toBeTruthy()
    })
  })

  it('reuses the exact same Idempotency-Key when retrying a failed create', async () => {
    const seenKeys: string[] = []
    let postAttempt = 0

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/api/v1/vault/items') && method === 'GET') {
        return new Response(JSON.stringify({ items: [], total_count: 0, has_more: false, next_offset: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/v1/vault/items') && method === 'POST') {
        postAttempt += 1
        const headers = new Headers(init?.headers)
        seenKeys.push(headers.get('idempotency-key') ?? '')
        if (postAttempt === 1) {
          return new Response(JSON.stringify({ code: 'internal_error', message: 'Temporary error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { envelope: VaultEnvelopeInput }
        return new Response(
          JSON.stringify({
            item: {
              id: '0190f200-0000-7000-8000-000000000055',
              version_id: 'ver-55',
              envelope: {
                ...parsed.envelope,
                category: parsed.envelope.category ?? 'credential',
                ciphertext_sha256: 'sha-55',
              },
              created_at: '2026-12-31T12:00:00.000Z',
              updated_at: '2026-12-31T12:00:00.000Z',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    }

    render(<Vault fetchImpl={fetchImpl} pbkdf2Iterations={100_000} />)

    await unlockEmptyVaultWithConfirmation('owner-vault-pass-2026')

    fireEvent.click(screen.getByTestId('vault-add-btn'))
    fireEvent.change(screen.getByTestId('vault-item-title'), { target: { value: 'Retryable Vault Entry' } })
    fireEvent.change(screen.getByTestId('vault-item-secret'), { target: { value: 'test-vault-value-one' } })

    // First save fails with 500
    fireEvent.click(screen.getByTestId('vault-save-btn'))
    await waitFor(() => expect(screen.getByTestId('vault-error')).toBeTruthy())

    // Retry without editing sends exact same Idempotency-Key
    fireEvent.click(screen.getByTestId('vault-save-btn'))
    await waitFor(() => expect(screen.getByText('Retryable Vault Entry')).toBeTruthy())

    expect(seenKeys).toHaveLength(2)
    expect(seenKeys[0]).toBeTruthy()
    expect(seenKeys[1]).toBe(seenKeys[0])
  })

  it('retries failed clipboard clear on window focus (even while locked) and keeps manual clear button visible until cleared', async () => {
    const server = makeMockVaultServer()
    let failNextClear = true
    const writeText = vi.fn().mockImplementation(async (text: string) => {
      if (text === '' && failNextClear) {
        failNextClear = false
        throw new Error('Document is not focused')
      }
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(<Vault fetchImpl={server.fetchImpl} pbkdf2Iterations={100_000} />)
    await unlockEmptyVaultWithConfirmation('owner-vault-pass-2026')

    fireEvent.click(screen.getByTestId('vault-add-btn'))
    fireEvent.change(screen.getByTestId('vault-item-title'), { target: { value: 'Clipboard Retry Entry' } })
    fireEvent.change(screen.getByTestId('vault-item-secret'), { target: { value: 'test-vault-value-one' } })
    fireEvent.click(screen.getByTestId('vault-save-btn'))
    await waitFor(() => expect(screen.getByText('Clipboard Retry Entry')).toBeTruthy())

    const itemId = [...server.store.keys()][0]!
    fireEvent.click(screen.getByTestId(`vault-copy-${itemId}`))
    await waitFor(() => expect(screen.getByTestId('vault-clipboard-banner')).toBeTruthy())

    // Lock triggers clearSensitiveClipboard -> first clear rejects
    fireEvent.click(screen.getByTestId('vault-lock-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('vault-lock-screen')).toBeTruthy()
      expect(screen.getByTestId('vault-clipboard-failed-banner')).toBeTruthy()
      expect(screen.getByTestId('vault-clear-clipboard-btn')).toBeTruthy()
    })

    // Window focus retries clearing even while locked and succeeds
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => {
      expect(screen.queryByTestId('vault-clipboard-failed-banner')).toBeNull()
    })
    expect(writeText).toHaveBeenLastCalledWith('')
  })

  it('requires inline 2-step confirmation before permanently deleting a vault item', async () => {
    const server = makeMockVaultServer()
    render(<Vault fetchImpl={server.fetchImpl} pbkdf2Iterations={100_000} />)
    await unlockEmptyVaultWithConfirmation('owner-vault-pass-2026')

    fireEvent.click(screen.getByTestId('vault-add-btn'))
    fireEvent.change(screen.getByTestId('vault-item-title'), { target: { value: 'Protected Recovery Key' } })
    fireEvent.change(screen.getByTestId('vault-item-secret'), { target: { value: 'test-vault-value-two' } })
    fireEvent.click(screen.getByTestId('vault-save-btn'))
    await waitFor(() => expect(screen.getByText('Protected Recovery Key')).toBeTruthy())

    const itemId = [...server.store.keys()][0]!

    // Single click on Delete must NOT delete; reveals Confirm delete + Cancel
    fireEvent.click(screen.getByTestId(`vault-delete-${itemId}`))
    expect(server.store.size).toBe(1)
    expect(screen.getByTestId(`vault-confirm-delete-${itemId}`)).toBeTruthy()
    expect(screen.getByTestId(`vault-cancel-delete-${itemId}`)).toBeTruthy()

    // Clicking Cancel hides confirmation and keeps item intact
    fireEvent.click(screen.getByTestId(`vault-cancel-delete-${itemId}`))
    expect(screen.queryByTestId(`vault-confirm-delete-${itemId}`)).toBeNull()
    expect(server.store.size).toBe(1)

    // Clicking Delete then Confirm delete permanently deletes the item
    fireEvent.click(screen.getByTestId(`vault-delete-${itemId}`))
    fireEvent.click(screen.getByTestId(`vault-confirm-delete-${itemId}`))
    await waitFor(() => {
      expect(screen.queryByText('Protected Recovery Key')).toBeNull()
    })
    expect(server.store.size).toBe(0)
  })
})
