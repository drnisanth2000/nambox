// V2-35: Streamable HTTP JSON-RPC 2.0 protocol dispatcher for Restricted `/mcp` Server.
import type { McpDataBackend } from './backend.js';
import { isHardDeniedWorkspace, normalizeWorkspaceName } from './sanitize.js';
import {
  GetRecordToolArgsSchema,
  MCP_PROTOCOL_VERSION,
  McpAuthError,
  ProposeCaptureToolArgsSchema,
  ProposeReplyDraftToolArgsSchema,
  ProposeTaskToolArgsSchema,
  SearchRecordsToolArgsSchema,
  type JsonRpcError,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpScope,
  type VerifiedMcpToken,
} from './types.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: McpScope;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'nambox.list_workspaces',
    description: 'List NamBox workspaces allowed for this MCP client (Clinic, Patient, Classified, and Vault are always excluded).',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'nambox.search_records',
    description: 'Search Codebook-sanitized records within this MCP client’s allowed workspaces. Protected PHI/Vault/held records are never returned.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive text query' },
        workspace: { type: 'string', description: 'Optional workspace filter (must be in allowlist)' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Max records to return (default 10)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'nambox.get_record',
    description: 'Fetch a single Codebook-sanitized record by UUID if it belongs to an allowed workspace and is not PHI/Vault/held.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        record_id: { type: 'string', format: 'uuid', description: 'Canonical record UUID' },
      },
      required: ['record_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'nambox.propose_capture',
    description: 'Create a pending NamBox proposal to capture a note for owner approval. Never mutates records directly.',
    requiredScope: 'mcp:propose',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        text: { type: 'string' },
        workspace: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        rationale: { type: 'string' },
      },
      required: ['title', 'text', 'workspace'],
      additionalProperties: false,
    },
  },
  {
    name: 'nambox.propose_task',
    description: 'Create a pending NamBox proposal for a task or follow-up for owner approval. Never mutates records directly.',
    requiredScope: 'mcp:propose',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        notes: { type: 'string' },
        workspace: { type: 'string' },
        due_at: { type: 'string', format: 'date-time' },
        waiting_on: { type: 'string' },
        rationale: { type: 'string' },
      },
      required: ['title', 'workspace'],
      additionalProperties: false,
    },
  },
  {
    name: 'nambox.propose_reply_draft',
    description: 'Create a pending NamBox proposal for a reply draft on an allowed record for owner approval. Never sends email.',
    requiredScope: 'mcp:propose',
    inputSchema: {
      type: 'object',
      properties: {
        mail_id: { type: 'string', format: 'uuid' },
        subject: { type: 'string' },
        body: { type: 'string' },
        workspace: { type: 'string' },
        rationale: { type: 'string' },
      },
      required: ['mail_id', 'subject', 'body', 'workspace'],
      additionalProperties: false,
    },
  },
];

export const JSONRPC_ERR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  FORBIDDEN: -32003,
  KILL_SWITCH: -32003,
} as const;

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): JsonRpcError {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data ? { data } : {}),
    },
  };
}

function assertWorkspaceAllowed(workspace: string, allowedWorkspaces: readonly string[]): string {
  const clean = workspace.trim();
  if (isHardDeniedWorkspace(clean)) {
    throw new McpAuthError(403, 'forbidden_workspace', 'Access to Clinic, Patient, Classified, and Vault workspaces is hard-denied');
  }
  const target = normalizeWorkspaceName(clean);
  const match = allowedWorkspaces.find((w) => normalizeWorkspaceName(w) === target);
  if (!match) {
    throw new McpAuthError(403, 'forbidden_workspace', `Workspace "${clean}" is not in this MCP client allowlist`);
  }
  return match;
}

function mcpToolResult(payload: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export interface HandleMcpOptions {
  onProposalCreated?: () => void;
}

export async function handleMcpJsonRpcRequest(
  req: JsonRpcRequest,
  verified: VerifiedMcpToken,
  backend: McpDataBackend,
  opts: HandleMcpOptions = {},
): Promise<{ status: 200 | 202; body: JsonRpcResponse | null }> {
  // JSON-RPC 2.0: notifications have no `id` and MUST NOT receive a response body.
  if (req.id === undefined) {
    return { status: 202, body: null };
  }

  const id = req.id;

  if (req.method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }

  if (req.method === 'initialize') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'nambox-restricted-mcp',
            version: '2.1.0',
          },
        },
      },
    };
  }

  if (req.method === 'tools/list') {
    const scopeSet = new Set(verified.scopes);
    const tools = MCP_TOOLS
      .filter((t) => scopeSet.has(t.requiredScope))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
    await backend.recordAudit({
      actorId: verified.client.id,
      actorKind: 'agent',
      action: 'mcp.read',
      outcome: 'committed',
      detail: {
        client_id: verified.client.id,
        method: 'tools/list',
        tool_count: tools.length,
      },
    });
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: { tools },
      },
    };
  }

  if (req.method === 'tools/call') {
    const params = req.params;
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      return {
        status: 200,
        body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, 'tools/call requires a tool name'),
      };
    }

    const toolName = params.name;
    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    const toolDef = MCP_TOOLS.find((t) => t.name === toolName);
    if (!toolDef) {
      return {
        status: 200,
        body: jsonRpcError(id, JSONRPC_ERR.METHOD_NOT_FOUND, `Unknown MCP tool: ${toolName}`),
      };
    }

    if (!verified.scopes.includes(toolDef.requiredScope)) {
      await backend.recordAudit({
        actorId: verified.client.id,
        actorKind: 'agent',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'insufficient_scope',
        detail: { client_id: verified.client.id, tool: toolName },
      });
      return {
        status: 200,
        body: jsonRpcError(id, JSONRPC_ERR.FORBIDDEN, `Tool ${toolName} requires scope ${toolDef.requiredScope}`, {
          code: 'insufficient_scope',
        }),
      };
    }

    try {
      if (toolName === 'nambox.list_workspaces') {
        const workspaces = await backend.listWorkspaces(verified.client.allowed_workspaces);
        await backend.recordAudit({
          actorId: verified.client.id,
          actorKind: 'agent',
          action: 'mcp.read',
          outcome: 'committed',
          detail: {
            client_id: verified.client.id,
            tool: toolName,
            workspace_count: workspaces.length,
          },
        });
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult({ workspaces }) },
        };
      }

      if (toolName === 'nambox.search_records') {
        const parsed = SearchRecordsToolArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            status: 200,
            body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid arguments'),
          };
        }
        const records = await backend.searchRecords({
          allowedWorkspaces: verified.client.allowed_workspaces,
          ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
          ...(parsed.data.workspace !== undefined ? { workspace: parsed.data.workspace } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
        });
        await backend.recordAudit({
          actorId: verified.client.id,
          actorKind: 'agent',
          action: 'mcp.read',
          outcome: 'committed',
          detail: {
            client_id: verified.client.id,
            tool: toolName,
            result_count: records.length,
            ...(parsed.data.workspace ? { workspace: parsed.data.workspace } : {}),
          },
        });
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult({ records }) },
        };
      }

      if (toolName === 'nambox.get_record') {
        const parsed = GetRecordToolArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            status: 200,
            body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid arguments'),
          };
        }
        const record = await backend.getRecord({
          recordId: parsed.data.record_id,
          allowedWorkspaces: verified.client.allowed_workspaces,
        });
        await backend.recordAudit({
          actorId: verified.client.id,
          actorKind: 'agent',
          action: 'mcp.read',
          outcome: 'committed',
          recordId: record ? record.id : null,
          detail: {
            client_id: verified.client.id,
            tool: toolName,
            found: record !== null,
          },
        });
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult({ record }) },
        };
      }

      if (toolName === 'nambox.propose_capture') {
        const parsed = ProposeCaptureToolArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            status: 200,
            body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid arguments'),
          };
        }
        const allowedWs = assertWorkspaceAllowed(parsed.data.workspace, verified.client.allowed_workspaces);
        const receipt = await backend.createPendingProposal({
          actionType: 'mcp.capture',
          params: {
            title: parsed.data.title,
            text: parsed.data.text,
            workspace: allowedWs,
            tags: parsed.data.tags ?? [],
            mcp_client_id: verified.client.id,
            mcp_client_name: verified.client.name,
          },
          rationale: parsed.data.rationale ?? `Proposed capture from MCP client "${verified.client.name}"`,
          aboutRecordId: null,
          clientId: verified.client.id,
        });
        opts.onProposalCreated?.();
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult(receipt) },
        };
      }

      if (toolName === 'nambox.propose_task') {
        const parsed = ProposeTaskToolArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            status: 200,
            body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid arguments'),
          };
        }
        const allowedWs = assertWorkspaceAllowed(parsed.data.workspace, verified.client.allowed_workspaces);
        const receipt = await backend.createPendingProposal({
          actionType: 'mcp.task',
          params: {
            title: parsed.data.title,
            notes: parsed.data.notes ?? '',
            workspace: allowedWs,
            due_at: parsed.data.due_at ?? null,
            waiting_on: parsed.data.waiting_on ?? null,
            mcp_client_id: verified.client.id,
            mcp_client_name: verified.client.name,
          },
          rationale: parsed.data.rationale ?? `Proposed task from MCP client "${verified.client.name}"`,
          aboutRecordId: null,
          clientId: verified.client.id,
        });
        opts.onProposalCreated?.();
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult(receipt) },
        };
      }

      if (toolName === 'nambox.propose_reply_draft') {
        const parsed = ProposeReplyDraftToolArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            status: 200,
            body: jsonRpcError(id, JSONRPC_ERR.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid arguments'),
          };
        }
        const allowedWs = assertWorkspaceAllowed(parsed.data.workspace, verified.client.allowed_workspaces);
        // Fail closed: verify target mail record is accessible and NOT PHI/Vault/held before creating proposal
        const target = await backend.getRecord({
          recordId: parsed.data.mail_id,
          allowedWorkspaces: verified.client.allowed_workspaces,
        });
        if (!target) {
          throw new McpAuthError(404, 'not_found', 'Target mail record not found');
        }
        if (target.kind !== 'mail') {
          throw new McpAuthError(422, 'invalid_record_kind', 'nambox.propose_reply_draft can only target mail records');
        }
        const receipt = await backend.createPendingProposal({
          actionType: 'mcp.reply_draft',
          params: {
            mail_id: parsed.data.mail_id,
            subject: parsed.data.subject,
            body: parsed.data.body,
            workspace: allowedWs,
            mcp_client_id: verified.client.id,
            mcp_client_name: verified.client.name,
          },
          rationale: parsed.data.rationale ?? `Proposed reply draft from MCP client "${verified.client.name}"`,
          aboutRecordId: parsed.data.mail_id,
          clientId: verified.client.id,
        });
        opts.onProposalCreated?.();
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpToolResult(receipt) },
        };
      }
    } catch (err) {
      if (err instanceof McpAuthError) {
        await backend.recordAudit({
          actorId: verified.client.id,
          actorKind: 'agent',
          action: 'mcp.auth_denied',
          outcome: 'refused',
          reason: err.code,
          detail: { client_id: verified.client.id, tool: toolName },
        });
        return {
          status: 200,
          body: jsonRpcError(id, JSONRPC_ERR.FORBIDDEN, err.message, { code: err.code }),
        };
      }
      throw err;
    }
  }

  return {
    status: 200,
    body: jsonRpcError(id, JSONRPC_ERR.METHOD_NOT_FOUND, `Method not found: ${req.method}`),
  };
}
