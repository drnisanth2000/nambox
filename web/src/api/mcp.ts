// V2-35: Typed web client helpers for Restricted MCP Server client management (`/api/v1/mcp/*`).
import { namboxFetch } from './http/transport'

export type McpScope = 'mcp:read' | 'mcp:propose'

export interface PublicMcpClient {
  id: string
  name: string
  allowed_workspaces: string[]
  scopes: McpScope[]
  redirect_uris: string[]
  created_at: string
  revoked_at: string | null
  last_used_at: string | null
  active: boolean
}

export interface McpClientsResponse {
  clients: PublicMcpClient[]
  mcp_endpoint: string
  oauth_metadata_url: string
  hard_denied_workspaces: string[]
}

export interface CreateMcpClientResponse {
  client: PublicMcpClient
  mcp_endpoint: string
  oauth_metadata_url: string
}

export interface RevokeMcpClientResponse {
  id: string
  revoked: true
  revoked_at: string
}

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

export async function listMcpClients(): Promise<McpClientsResponse> {
  const res = await namboxFetch('/api/v1/mcp/clients', { method: 'GET' }, { readOnly: true })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not load MCP clients (${res.status})`
    throw new Error(message)
  }
  return data as McpClientsResponse
}

export async function createMcpClient(input: {
  name: string
  allowed_workspaces: string[]
  scopes?: McpScope[]
  redirect_uris?: string[]
}): Promise<CreateMcpClientResponse> {
  const res = await namboxFetch('/api/v1/mcp/clients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not create MCP client (${res.status})`
    throw new Error(message)
  }
  return data as CreateMcpClientResponse
}

export async function revokeMcpClient(clientId: string): Promise<RevokeMcpClientResponse> {
  const res = await namboxFetch(`/api/v1/mcp/clients/${encodeURIComponent(clientId)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `Could not revoke MCP client (${res.status})`
    throw new Error(message)
  }
  return data as RevokeMcpClientResponse
}
