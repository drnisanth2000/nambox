// V2-35: Restricted MCP Access management card in Settings.
// Enforces workspace allowlist (Clinic, Patient, Classified, and Vault disabled/unchecked by default),
// zero token echo after creation, instant client revocation, and V2-25 wipe on auth expiry / CF re-auth.
import { useEffect, useMemo, useRef, useState } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import {
  createMcpClient,
  listMcpClients,
  revokeMcpClient,
  type PublicMcpClient,
} from '../../api/mcp'
import css from './Settings.module.css'

const HARD_DENIED_SET = new Set(['clinic', 'patient', 'classified', 'vault'])
const DEFAULT_FALLBACK_WORKSPACES = ['Personal', 'Business']

export interface McpAccessCardProps {
  workspaceNames?: string[]
}

function isHardDenied(name: string): boolean {
  const norm = name.trim().toLowerCase()
  if (HARD_DENIED_SET.has(norm)) return true
  for (const d of HARD_DENIED_SET) {
    if (norm.startsWith(`${d} `) || norm.startsWith(`${d}-`) || norm.startsWith(`${d}_`)
      || norm.endsWith(` ${d}`) || norm.endsWith(`-${d}`) || norm.endsWith(`_${d}`)) {
      return true
    }
  }
  return false
}

function formatDate(iso: string): string {
  return iso.slice(0, 10)
}

export function McpAccessCard({ workspaceNames = [] }: McpAccessCardProps = {}) {
  const [clients, setClients] = useState<PublicMcpClient[]>([])
  const [endpointUrl, setEndpointUrl] = useState<string>(() =>
    typeof window !== 'undefined' ? `${window.location.origin}/mcp` : '/mcp',
  )
  const [metadataUrl, setMetadataUrl] = useState<string>(() =>
    typeof window !== 'undefined'
      ? `${window.location.origin}/.well-known/oauth-authorization-server`
      : '/.well-known/oauth-authorization-server',
  )
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [redirectUrisInput, setRedirectUrisInput] = useState('')
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<string[]>([])
  const [creating, setCreating] = useState(false)
  const [createdClient, setCreatedClient] = useState<PublicMcpClient | null>(null)
  const [copiedEndpoint, setCopiedEndpoint] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Incremented ONLY on auth wipe (401 / CF_REAUTH_EVENT) so independent create/revoke mutations never cancel each other. */
  const wipeGenRef = useRef(0)
  /** Incremented on wipe/create/revoke/reload so stale GET list responses never overwrite newer state. */
  const listLoadGenRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const workspaceOptions = useMemo(() => {
    const allowed: string[] = []
    const seen = new Set<string>()
    const source = workspaceNames.length > 0 ? workspaceNames : DEFAULT_FALLBACK_WORKSPACES
    for (const ws of source) {
      const clean = ws.trim()
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (!isHardDenied(clean)) {
        allowed.push(clean)
      }
    }
    if (allowed.length === 0) {
      allowed.push('Personal')
    }
    return {
      allowed,
      hardDenied: ['Clinic', 'Vault'],
    }
  }, [workspaceNames])

  // V2-25: Deterministic wipe of in-memory MCP state on auth expiry / 401 / CF Access re-auth
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleAuthWipe = () => {
      wipeGenRef.current += 1
      listLoadGenRef.current += 1
      setClients([])
      setCreatedClient(null)
      setName('')
      setRedirectUrisInput('')
      setSelectedWorkspaces([])
      setError(null)
      setLoadError(null)
      setLoading(false)
    }
    window.addEventListener('nambox:unauthorized', handleAuthWipe)
    window.addEventListener(CF_REAUTH_EVENT, handleAuthWipe)
    return () => {
      window.removeEventListener('nambox:unauthorized', handleAuthWipe)
      window.removeEventListener(CF_REAUTH_EVENT, handleAuthWipe)
    }
  }, [])

  async function reloadClients() {
    const gen = ++listLoadGenRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const res = await listMcpClients()
      if (!mountedRef.current || listLoadGenRef.current !== gen) return
      if (Array.isArray(res?.clients)) setClients(res.clients)
      if (typeof res?.mcp_endpoint === 'string' && res.mcp_endpoint) {
        setEndpointUrl(res.mcp_endpoint)
      }
      if (typeof res?.oauth_metadata_url === 'string' && res.oauth_metadata_url) {
        setMetadataUrl(res.oauth_metadata_url)
      }
    } catch (err) {
      if (!mountedRef.current || listLoadGenRef.current !== gen) return
      setLoadError(err instanceof Error ? err.message : 'Could not load MCP clients.')
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    const gen = ++listLoadGenRef.current
    setLoading(true)
    setLoadError(null)
    void listMcpClients()
      .then((res) => {
        if (!active || listLoadGenRef.current !== gen) return
        if (Array.isArray(res?.clients)) setClients(res.clients)
        if (typeof res?.mcp_endpoint === 'string' && res.mcp_endpoint) {
          setEndpointUrl(res.mcp_endpoint)
        }
        if (typeof res?.oauth_metadata_url === 'string' && res.oauth_metadata_url) {
          setMetadataUrl(res.oauth_metadata_url)
        }
      })
      .catch((err) => {
        if (!active || listLoadGenRef.current !== gen) return
        setLoadError(err instanceof Error ? err.message : 'Could not load MCP clients.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  function toggleWorkspace(ws: string) {
    if (isHardDenied(ws)) return
    setSelectedWorkspaces((prev) =>
      prev.includes(ws) ? prev.filter((item) => item !== ws) : [...prev, ws],
    )
  }

  async function handleCopyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpointUrl)
      setCopiedEndpoint(true)
    } catch {
      setError('Could not copy to clipboard — please select and copy the MCP endpoint URL manually.')
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    if (creating) return
    const cleanName = name.trim()
    if (!cleanName) {
      setError('Enter a name for this MCP client.')
      return
    }
    if (selectedWorkspaces.length === 0) {
      setError('Select at least one allowed workspace.')
      return
    }
    const parsedRedirectUris = redirectUrisInput
      .split(/[\n,]+/)
      .map((u) => u.trim())
      .filter(Boolean)

    setCreating(true)
    setError(null)
    const wipeGenAtStart = wipeGenRef.current
    listLoadGenRef.current += 1
    try {
      const res = await createMcpClient({
        name: cleanName,
        allowed_workspaces: selectedWorkspaces,
        ...(parsedRedirectUris.length > 0 ? { redirect_uris: parsedRedirectUris } : {}),
      })
      if (!mountedRef.current || wipeGenRef.current !== wipeGenAtStart) return
      setCreatedClient(res.client)
      setClients((prev) => [res.client, ...prev])
      setLoadError(null)
      setLoading(false)
      setName('')
      setRedirectUrisInput('')
      setSelectedWorkspaces([])
      if (res.mcp_endpoint) setEndpointUrl(res.mcp_endpoint)
      if (res.oauth_metadata_url) setMetadataUrl(res.oauth_metadata_url)
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== wipeGenAtStart) return
      setError(err instanceof Error ? err.message : 'Could not create MCP client.')
    } finally {
      if (mountedRef.current) setCreating(false)
    }
  }

  async function handleRevoke(clientId: string) {
    setRevokingId(clientId)
    setError(null)
    const wipeGenAtStart = wipeGenRef.current
    listLoadGenRef.current += 1
    try {
      const res = await revokeMcpClient(clientId)
      if (!mountedRef.current || wipeGenRef.current !== wipeGenAtStart) return
      setClients((prev) =>
        prev.map((c) => (c.id === clientId ? { ...c, active: false, revoked_at: res.revoked_at } : c)),
      )
      if (createdClient?.id === clientId) setCreatedClient(null)
    } catch (err) {
      if (!mountedRef.current || wipeGenRef.current !== wipeGenAtStart) return
      setError(err instanceof Error ? err.message : 'Could not revoke MCP client.')
    } finally {
      if (mountedRef.current) setRevokingId(null)
    }
  }

  const activeCount = clients.filter((c) => c.active).length

  return (
    <section className={css.card} aria-labelledby="settings-restricted-mcp" data-testid="mcp-access-card">
      <div className={css.rowBetween}>
        <h2 id="settings-restricted-mcp" className={css.cardTitle}>
          Restricted MCP Access
        </h2>
        <span className={`${css.badge} ${activeCount > 0 ? css.badgeOk : css.badgeMuted}`}>
          {loadError ? 'Load error' : `${activeCount} active`}
        </span>
      </div>
      <p className={css.cardLead}>
        Connect external AI tools over Streamable HTTP using OAuth 2.1 + PKCE (S256). Reads are Codebook-sanitized, writes create pending proposals only, and Clinic &amp; Vault are always hard-denied.
      </p>

      <div className={css.field} style={{ marginBottom: 12 }}>
        <span className={css.fieldLabel}>MCP Endpoint URL</span>
        <div className={css.rowBetween} style={{ gap: 8 }}>
          <code className={css.mono} data-testid="mcp-endpoint-url" style={{ wordBreak: 'break-all' }}>
            {endpointUrl}
          </code>
          <button
            type="button"
            className={css.button}
            onClick={() => void handleCopyEndpoint()}
          >
            {copiedEndpoint ? 'Copied' : 'Copy endpoint'}
          </button>
        </div>
        <div className={css.meta} style={{ marginTop: 4 }}>
          OAuth metadata: <code className={css.mono}>{metadataUrl}</code>
        </div>
      </div>

      <form onSubmit={(e) => void handleCreate(e)} style={{ marginBottom: 14 }}>
        <div className={css.field} style={{ marginBottom: 10 }}>
          <label htmlFor="mcp-client-name" className={css.fieldLabel}>
            Client name
          </label>
          <input
            id="mcp-client-name"
            type="text"
            className={css.input}
            placeholder="e.g. Claude Desktop"
            maxLength={80}
            value={name}
            disabled={creating}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className={css.field} style={{ marginBottom: 10 }}>
          <label htmlFor="mcp-client-redirect-uris" className={css.fieldLabel}>
            OAuth Callback / Redirect URI(s) (optional)
          </label>
          <input
            id="mcp-client-redirect-uris"
            type="text"
            className={css.input}
            placeholder="http://127.0.0.1:8787/callback"
            value={redirectUrisInput}
            disabled={creating}
            onChange={(e) => setRedirectUrisInput(e.target.value)}
          />
        </div>

        <fieldset style={{ border: 'none', padding: 0, margin: '0 0 10px' }}>
          <legend className={css.fieldLabel} style={{ marginBottom: 6 }}>
            Allowed workspaces
          </legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {workspaceOptions.allowed.map((ws) => (
              <label key={ws} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={selectedWorkspaces.includes(ws)}
                  disabled={creating}
                  onChange={() => toggleWorkspace(ws)}
                />
                <span>{ws}</span>
              </label>
            ))}
            {workspaceOptions.hardDenied.map((ws) => (
              <label
                key={ws}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                  opacity: 0.6,
                }}
                title={`${ws} is hard-denied for MCP access`}
              >
                <input
                  type="checkbox"
                  checked={false}
                  disabled
                  readOnly
                  aria-label={`${ws} (hard-denied)`}
                />
                <span>{ws} (hard-denied)</span>
              </label>
            ))}
          </div>
        </fieldset>

        <button type="submit" className={css.button} disabled={creating}>
          {creating ? 'Creating…' : 'Create MCP client'}
        </button>
      </form>

      {createdClient ? (
        <div
          role="status"
          data-testid="mcp-client-created"
          style={{
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--border)',
            marginBottom: 12,
            fontSize: 13,
          }}
        >
          <strong>Client registered: {createdClient.name}</strong>
          <div className={css.meta} style={{ marginTop: 4 }}>
            Client ID: <code className={css.mono}>{createdClient.id}</code>
          </div>
          <div className={css.meta} style={{ marginTop: 4 }}>
            Complete OAuth 2.1 + PKCE (S256) sign-in from your MCP client. Access tokens are short-lived and never echoed here.
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className={css.error}>
          {error}
        </p>
      ) : null}

      {loading ? (
        <p className={css.meta}>Loading MCP clients…</p>
      ) : loadError !== null ? (
        <div role="alert" className={css.rowBetween} style={{ gap: 8 }}>
          <span className={css.error}>{loadError}</span>
          <button type="button" className={css.button} onClick={() => void reloadClients()}>
            Retry
          </button>
        </div>
      ) : clients.length === 0 ? (
        <p className={css.meta}>No MCP clients registered yet.</p>
      ) : (
        <ul className={css.deviceList} aria-label="Registered MCP clients">
          {clients.map((client) => (
            <li key={client.id} className={css.deviceRow}>
              <div>
                <div className={css.deviceName}>
                  {client.name}{' '}
                  <span className={`${css.badge} ${client.active ? css.badgeOk : css.badgeMuted}`}>
                    {client.active ? 'Active' : 'Revoked'}
                  </span>
                </div>
                <div className={css.meta}>
                  Workspaces: {client.allowed_workspaces.join(', ')} · Created {formatDate(client.created_at)}
                  {client.last_used_at ? ` · Last used ${formatDate(client.last_used_at)}` : ''}
                </div>
              </div>
              {client.active ? (
                <button
                  type="button"
                  className={css.button}
                  disabled={revokingId === client.id}
                  onClick={() => void handleRevoke(client.id)}
                >
                  {revokingId === client.id ? 'Revoking…' : 'Revoke'}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
