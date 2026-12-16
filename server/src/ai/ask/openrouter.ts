// C5, OpenRouter transport. Enforces zero data retention before anything leaves the server.
// Tests use FakeOpenRouterTransport; no test calls the real OpenRouter.
import type { ChatMessage } from './prompt.js';

export interface OpenRouterRequest {
  model: string;
  messages: readonly ChatMessage[];
  /** Must be true; any request without zero data retention is refused before sending. */
  zeroDataRetention: boolean;
}

export interface OpenRouterResponse {
  /** Raw text content from the model's choice. */
  content: string;
  /** Provider-reported token usage, if returned. */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
  };
}

export interface OpenRouterTransport {
  send(request: OpenRouterRequest): Promise<OpenRouterResponse>;
}

/** Raised when a caller tries to send without zero data retention enabled. */
export class ZeroDataRetentionRequired extends Error {
  constructor() {
    super('OpenRouter request refused: zero data retention must be enabled');
    this.name = 'ZeroDataRetentionRequired';
  }
}

export function assertZeroDataRetention(request: OpenRouterRequest): void {
  if (request.zeroDataRetention !== true) {
    throw new ZeroDataRetentionRequired();
  }
}

/** Builds the exact wire JSON payload sent to OpenRouter, always pinning ZDR. */
export function buildOpenRouterPayload(request: OpenRouterRequest): Record<string, unknown> {
  assertZeroDataRetention(request);
  return {
    model: request.model,
    messages: request.messages,
    response_format: { type: 'json_object' },
    provider: {
      data_collection: 'deny',
      zdr: true,
    },
  };
}

/** Real HTTP transport for OpenRouter (never invoked in tests). */
export class HttpOpenRouterTransport implements OpenRouterTransport {
  constructor(private readonly o: {
    getApiKey: () => Promise<string | null>;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }) {}

  async send(request: OpenRouterRequest): Promise<OpenRouterResponse> {
    const payload = buildOpenRouterPayload(request);
    const rawKey = await this.o.getApiKey();
    const apiKey = rawKey?.trim() ?? '';
    if (!apiKey) throw new Error('OpenRouter API key is not configured');
    const url = `${(this.o.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/chat/completions`;
    const timeoutMs = this.o.timeoutMs ?? 30_000;
    const res = await (this.o.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`OpenRouter request failed with status ${res.status}`);
    let body: {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    try {
      body = await res.json() as typeof body;
    } catch {
      throw new Error('OpenRouter returned malformed JSON');
    }
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('OpenRouter returned no message content');
    const usage: NonNullable<OpenRouterResponse['usage']> = {};
    if (typeof body.usage?.prompt_tokens === 'number') usage.promptTokens = body.usage.prompt_tokens;
    if (typeof body.usage?.completion_tokens === 'number') usage.completionTokens = body.usage.completion_tokens;
    if (typeof body.usage?.prompt_tokens_details?.cached_tokens === 'number') {
      usage.cachedTokens = body.usage.prompt_tokens_details.cached_tokens;
    }
    return {
      content,
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
    };
  }
}

/** In-memory fake OpenRouter for tests. Records every request that passed the ZDR guard. */
export class FakeOpenRouterTransport implements OpenRouterTransport {
  readonly sent: OpenRouterRequest[] = [];
  readonly payloads: Record<string, unknown>[] = [];

  constructor(private handler: (req: OpenRouterRequest) => string | OpenRouterResponse | Promise<string | OpenRouterResponse>) {}

  setHandler(handler: (req: OpenRouterRequest) => string | OpenRouterResponse | Promise<string | OpenRouterResponse>): void {
    this.handler = handler;
  }

  async send(request: OpenRouterRequest): Promise<OpenRouterResponse> {
    const payload = buildOpenRouterPayload(request);
    this.sent.push(request);
    this.payloads.push(payload);
    const out = await this.handler(request);
    return typeof out === 'string' ? { content: out } : out;
  }
}
