// @vitest-environment jsdom
// V2-35: Unit tests for Restricted MCP Access Settings card.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { McpAccessCard } from './McpAccessCard'

let fetchSpy: ReturnType<typeof vi.spyOn> | null = null

beforeEach(() => {
  fetchSpy = null
})

afterEach(() => {
  fetchSpy?.mockRestore()
  fetchSpy = null
  cleanup()
})

describe('McpAccessCard (V2-35)', () => {
  it('renders endpoint URL, keeps Clinic & Vault disabled/unchecked, creates client without token echo, revokes, and wipes on auth expiry', async () => {
    const createdClient = {
      id: '01950000-0000-7000-8000-000000000901',
      name: 'Claude Desktop',
      allowed_workspaces: ['Personal'],
      scopes: ['mcp:read', 'mcp:propose'],
      redirect_uris: [],
      created_at: '2026-12-31T10:00:00.000Z',
      revoked_at: null,
      last_used_at: null,
      active: true,
    }

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/v1/mcp/clients' && method === 'GET') {
        return new Response(
          JSON.stringify({
            clients: [],
            mcp_endpoint: 'https://nambox.example.test/mcp',
            oauth_metadata_url: 'https://nambox.example.test/.well-known/oauth-authorization-server',
            hard_denied_workspaces: ['clinic', 'patient', 'classified', 'vault'],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/v1/mcp/clients' && method === 'POST') {
        return new Response(
          JSON.stringify({
            client: createdClient,
            mcp_endpoint: 'https://nambox.example.test/mcp',
            oauth_metadata_url: 'https://nambox.example.test/.well-known/oauth-authorization-server',
          }),
          { status: 201 },
        )
      }
      if (url === `/api/v1/mcp/clients/${createdClient.id}` && method === 'DELETE') {
        return new Response(
          JSON.stringify({
            id: createdClient.id,
            revoked: true,
            revoked_at: '2026-12-31T10:05:00.000Z',
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })

    render(<McpAccessCard workspaceNames={['Personal', 'Business', 'Clinic', 'Vault']} />)

    expect(await screen.findByText('https://nambox.example.test/mcp')).toBeTruthy()

    // Clinic and Vault checkboxes are disabled and unchecked by default
    const clinicBox = screen.getByLabelText('Clinic (hard-denied)') as HTMLInputElement
    const vaultBox = screen.getByLabelText('Vault (hard-denied)') as HTMLInputElement
    expect(clinicBox.disabled).toBe(true)
    expect(clinicBox.checked).toBe(false)
    expect(vaultBox.disabled).toBe(true)
    expect(vaultBox.checked).toBe(false)

    // Create client allowed on Personal
    fireEvent.change(screen.getByLabelText('Client name'), { target: { value: 'Claude Desktop' } })
    fireEvent.click(screen.getByLabelText('Personal'))
    fireEvent.click(screen.getByRole('button', { name: 'Create MCP client' }))

    const statusBox = await screen.findByTestId('mcp-client-created')
    expect(statusBox.textContent).toContain('Claude Desktop')
    expect(statusBox.textContent).toContain(createdClient.id)
    // Zero token echo
    expect(statusBox.textContent).not.toContain('nbmcp_')

    // Revoke client
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    await waitFor(() => {
      expect(screen.getByText('Revoked')).toBeTruthy()
    })

    // V2-25: Auth expiry event wipes in-memory clients list immediately
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
    await waitFor(() => {
      expect(screen.getByText('No MCP clients registered yet.')).toBeTruthy()
    })
  })

  it('shows loadError banner with Retry button instead of empty-state copy when initial load fails', async () => {
    let attempts = 0
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) {
        return new Response(JSON.stringify({ message: 'MCP backend unavailable' }), { status: 500 })
      }
      return new Response(
        JSON.stringify({
          clients: [],
          mcp_endpoint: 'https://nambox.example.test/mcp',
          oauth_metadata_url: 'https://nambox.example.test/.well-known/oauth-authorization-server',
          hard_denied_workspaces: ['clinic', 'patient', 'classified', 'vault'],
        }),
        { status: 200 },
      )
    })

    render(<McpAccessCard workspaceNames={['Personal']} />)

    expect(await screen.findByText('MCP backend unavailable')).toBeTruthy()
    expect(screen.queryByText('No MCP clients registered yet.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No MCP clients registered yet.')).toBeTruthy()
    expect(attempts).toBe(2)
  })

  it('wipes state on CF_REAUTH_EVENT and ignores stale initial GET resolving after a create mutation', async () => {
    let resolveInitialGet!: (res: Response) => void
    const initialGetPromise = new Promise<Response>((resolve) => {
      resolveInitialGet = resolve
    })
    const createdClient = {
      id: '01950000-0000-7000-8000-000000000902',
      name: 'Fast Created Client',
      allowed_workspaces: ['Personal'],
      scopes: ['mcp:read', 'mcp:propose'],
      redirect_uris: [],
      created_at: '2026-12-31T10:00:00.000Z',
      revoked_at: null,
      last_used_at: null,
      active: true,
    }

    const postedBodies: Array<Record<string, unknown>> = []
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/v1/mcp/clients' && method === 'GET') {
        return initialGetPromise
      }
      if (url === '/api/v1/mcp/clients' && method === 'POST') {
        postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(
          JSON.stringify({
            client: createdClient,
            mcp_endpoint: 'https://nambox.example.test/mcp',
            oauth_metadata_url: 'https://nambox.example.test/.well-known/oauth-authorization-server',
          }),
          { status: 201 },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })

    render(<McpAccessCard workspaceNames={['Personal']} />)

    // Create client with redirect_uris BEFORE initial GET resolves
    fireEvent.change(screen.getByLabelText('Client name'), { target: { value: 'Fast Created Client' } })
    fireEvent.change(screen.getByLabelText('OAuth Callback / Redirect URI(s) (optional)'), {
      target: { value: 'http://127.0.0.1:8787/callback, https://client.example.test/cb' },
    })
    fireEvent.click(screen.getByLabelText('Personal'))
    fireEvent.click(screen.getByRole('button', { name: 'Create MCP client' }))

    expect(await screen.findByText('Fast Created Client')).toBeTruthy()
    expect(postedBodies[0]?.redirect_uris).toEqual(['http://127.0.0.1:8787/callback', 'https://client.example.test/cb'])

    // Explicitly flush the delayed stale initial GET microtasks inside act() -> must NOT overwrite the newly created client
    await act(async () => {
      resolveInitialGet(
        new Response(
          JSON.stringify({
            clients: [],
            mcp_endpoint: 'https://nambox.example.test/mcp',
            oauth_metadata_url: 'https://nambox.example.test/.well-known/oauth-authorization-server',
            hard_denied_workspaces: ['clinic', 'patient', 'classified', 'vault'],
          }),
          { status: 200 },
        ),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('Fast Created Client')).toBeTruthy()

    // V2-25: CF_REAUTH_EVENT deterministically wipes all MCP state
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })
    await waitFor(() => {
      expect(screen.getByText('No MCP clients registered yet.')).toBeTruthy()
    })
  })
})
