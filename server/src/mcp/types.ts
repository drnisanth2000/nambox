// V2-35: Restricted Streamable HTTP `/mcp` Server — shared types, constants, and Zod schemas.
import { z } from 'zod';

export const MCP_CLIENT_KIND = 'mcp_client' as const;
export const MCP_SECRET_NAME = 'mcp_oauth_v1' as const;
export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;
export const MCP_ACCESS_TOKEN_PREFIX = 'nbmcp_' as const;
export const MCP_AUTH_CODE_PREFIX = 'nbcode_' as const;

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3_600; // 1 hour
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 86_400; // 24 hours
export const AUTH_CODE_TTL_SECONDS = 300; // 5 minutes
export const MAX_MCP_CLIENTS_PER_TENANT = 25;
export const MAX_ACTIVE_TOKENS_PER_TENANT = 200;
export const MAX_PENDING_AUTH_CODES = 100;
export const MAX_MCP_BODY_BYTES = 65_536; // 64 KiB

/** Workspaces hard-denied by default on every MCP client and tool call (V2-35, Rule 1). */
export const HARD_DENIED_WORKSPACES_LIST = [
  'clinic',
  'patient',
  'classified',
  'vault',
] as const;

export const HARD_DENIED_WORKSPACES: ReadonlySet<string> = new Set(HARD_DENIED_WORKSPACES_LIST);

export const MCP_SCOPES_LIST = ['mcp:read', 'mcp:propose'] as const;
export type McpScope = (typeof MCP_SCOPES_LIST)[number];

export class McpAuthError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 503;
  readonly code: string;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 422 | 503, code: string, message: string) {
    super(message);
    this.name = 'McpAuthError';
    this.status = status;
    this.code = code;
  }
}

export interface StoredMcpClient {
  id: string;
  name: string;
  allowed_workspaces: string[];
  scopes: McpScope[];
  redirect_uris: string[];
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface PublicMcpClient {
  id: string;
  name: string;
  allowed_workspaces: string[];
  scopes: McpScope[];
  redirect_uris: string[];
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  active: boolean;
}

export interface StoredMcpAuthCode {
  id: string;
  code_hash: string;
  client_id: string;
  code_challenge: string;
  code_challenge_method: 'S256';
  redirect_uri: string | null;
  scopes: McpScope[];
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

export interface StoredMcpAccessToken {
  id: string;
  token_hash: string;
  client_id: string;
  scopes: McpScope[];
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface McpOAuthState {
  clients: StoredMcpClient[];
  auth_codes: StoredMcpAuthCode[];
  access_tokens: StoredMcpAccessToken[];
}

export interface VerifiedMcpToken {
  token_id: string;
  client: PublicMcpClient;
  scopes: McpScope[];
  expires_at: string;
}

export interface OAuthAuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  response_types_supported: ['code'];
  grant_types_supported: ['authorization_code'];
  code_challenge_methods_supported: ['S256'];
  token_endpoint_auth_methods_supported: ['none'];
  scopes_supported: readonly McpScope[];
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: '2.0';
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: Record<string, unknown>;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export const CreateMcpClientSchema = z.object({
  name: z.string().trim().min(1, 'Client name is required').max(80, 'Client name must be 80 characters or fewer'),
  allowed_workspaces: z
    .array(z.string().trim().min(1).max(80))
    .min(1, 'Select at least one allowed workspace')
    .max(20),
  scopes: z.array(z.enum(MCP_SCOPES_LIST)).min(1).max(2).optional(),
  redirect_uris: z.array(z.string().trim().min(1).max(512)).max(10).optional(),
});

export const AuthorizeRequestSchema = z.object({
  client_id: z.string().uuid('client_id must be a valid UUID'),
  code_challenge: z.string().min(1, 'code_challenge is required').max(128),
  code_challenge_method: z.string().min(1, 'code_challenge_method is required'),
  redirect_uri: z.string().trim().max(512).optional(),
  scope: z.string().trim().max(128).optional(),
  state: z.string().max(256).optional(),
});

export const TokenExchangeSchema = z.object({
  grant_type: z.string().min(1),
  code: z.string().min(1).max(256),
  code_verifier: z.string().min(1).max(256),
  client_id: z.string().uuid('client_id must be a valid UUID'),
  redirect_uri: z.string().trim().max(512).optional(),
});

export const SearchRecordsToolArgsSchema = z.object({
  query: z.string().trim().max(200).optional(),
  workspace: z.string().trim().min(1).max(80).optional(),
  limit: z.number().int().min(1).max(25).optional(),
});

export const GetRecordToolArgsSchema = z.object({
  record_id: z.string().uuid('record_id must be a valid UUID'),
});

export const ProposeCaptureToolArgsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(8_000),
  workspace: z.string().trim().min(1).max(80),
  tags: z.array(z.string().trim().min(1).max(48)).max(10).optional(),
  rationale: z.string().trim().min(1).max(500).optional(),
});

export const ProposeTaskToolArgsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(4_000).optional(),
  workspace: z.string().trim().min(1).max(80),
  due_at: z.string().datetime({ offset: true }).optional(),
  waiting_on: z.string().trim().max(120).optional(),
  rationale: z.string().trim().min(1).max(500).optional(),
});

export const ProposeReplyDraftToolArgsSchema = z.object({
  mail_id: z.string().uuid('mail_id must be a valid UUID'),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8_000),
  workspace: z.string().trim().min(1).max(80),
  rationale: z.string().trim().min(1).max(500).optional(),
});
