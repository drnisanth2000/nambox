// C5, end-to-end AI ask flow:
//   budget gate -> fresh C2 encode -> fixed-order prompt (241) -> C3 leak check -> ZDR guard
//   -> OpenRouter -> per-tenant RLS exchange store (encrypted for patient mail)
//   -> Zod schema validation -> server-side decode (or DecodeMismatch owner card)
//   -> ephemeral codebook discarded.
// A second try (retry) runs this entire pipeline again from scratch with fresh codes, a fresh
// leak check and a fresh budget check.
import type { Sql } from 'postgres';
import type { BudgetName, DecodeMismatch } from '../../../../web/src/api/contract.js';
import type { Keyring } from '../../secrets/keyring.js';
import { encode, type EncodeInput } from '../encode/encoder.js';
import type { PresidioClient } from '../encode/presidio.js';
import { checkLeak, type BlockLog, type HitKind } from '../leak/leak.js';
import { CodeSpellingMemory, decodeText } from '../decode/decoder.js';
import { DecodeMismatchService } from '../decode/mismatches.js';
import {
  assertZeroDataRetention, buildOpenRouterPayload, ZeroDataRetentionRequired,
  type OpenRouterTransport,
} from './openrouter.js';
import { buildPromptMessages, findUnsafeOpeningHits, type PromptConfig } from './prompt.js';
import { validateModelAnswer, type AllowedAction } from './schema.js';
import { AiExchangeStore } from './store.js';

/** PROVISIONAL until C8: budget gate stub that tests can switch to refuse. */
export interface BudgetGate {
  check(budget: BudgetName): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export const ALLOW_ALL_BUDGET: BudgetGate = {
  check: async () => ({ ok: true }),
};

export interface AskInput {
  mailId: string;
  model: string;
  budget: BudgetName;
  /** True for patient / clinical mail: enables strict leak check and AES-256-GCM exchange encryption. */
  phi: boolean;
  /** Must be true; false refuses before sending anything to OpenRouter. */
  zeroDataRetention: boolean;
  encodeInput: EncodeInput;
  promptConfig: PromptConfig;
}

export interface DecodedSuggestion {
  exchangeId: string;
  knownTags: string[];
  /** Tags outside the owner's list, shown as "new suggestion". */
  newSuggestions: string[];
  action: AllowedAction | null;
  summary: string;
  cachedTokens?: number;
  /** Provider-reported token usage when present on the OpenRouter response. */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    costMicros?: number;
  };
}

export type AskResult =
  | { ok: true; suggestion: DecodedSuggestion }
  | { ok: false; reason: 'budget_refused'; detail: string }
  | { ok: false; reason: 'zero_data_retention_required' }
  | { ok: false; reason: 'leak_blocked'; hits: HitKind[] }
  | { ok: false; reason: 'malformed_answer'; exchangeId: string }
  | { ok: false; reason: 'unmatched_code'; exchangeId: string; mismatch: DecodeMismatch };

export interface AiAskerOptions {
  sql: Sql;
  tenantId: string;
  presidio: PresidioClient;
  transport: OpenRouterTransport;
  blockLog: BlockLog;
  keyring?: Keyring;
  budgetGate?: BudgetGate;
  spellingMemory?: CodeSpellingMemory;
  now?: () => Date;
  randomBytes?: (n: number) => Uint8Array;
}

export class AiAsker {
  private readonly store: AiExchangeStore;
  private readonly mismatches: DecodeMismatchService;
  private readonly budgetGate: BudgetGate;
  private readonly spellingMemory: CodeSpellingMemory;
  private readonly now: () => Date;

  constructor(private readonly o: AiAskerOptions) {
    this.store = new AiExchangeStore({ sql: o.sql, tenantId: o.tenantId, ...(o.keyring ? { keyring: o.keyring } : {}) });
    this.mismatches = new DecodeMismatchService({ sql: o.sql, tenantId: o.tenantId, ...(o.keyring ? { keyring: o.keyring } : {}) });
    this.budgetGate = o.budgetGate ?? ALLOW_ALL_BUDGET;
    this.spellingMemory = o.spellingMemory ?? new CodeSpellingMemory();
    this.now = o.now ?? (() => new Date());
  }

  get decodeMismatches(): DecodeMismatchService {
    return this.mismatches;
  }

  get exchanges(): AiExchangeStore {
    return this.store;
  }

  async ask(input: AskInput): Promise<AskResult> {
    // 1. Check zero data retention before doing any external work.
    try {
      assertZeroDataRetention({ model: input.model, messages: [], zeroDataRetention: input.zeroDataRetention });
    } catch (err) {
      if (err instanceof ZeroDataRetentionRequired) {
        return { ok: false, reason: 'zero_data_retention_required' };
      }
      throw err;
    }

    // 2. Check budget gate (C8 replaces this stub with real monthly caps).
    const budgetDecision = await this.budgetGate.check(input.budget);
    if (!budgetDecision.ok) {
      return { ok: false, reason: 'budget_refused', detail: budgetDecision.reason };
    }

    // Snapshot phi once before any await so caller mutation cannot weaken leak check or encryption.
    const isPhi = input.phi === true;
    // Fail fast before calling OpenRouter if patient mail cannot be encrypted at rest.
    if (isPhi && !this.o.keyring) {
      throw new Error('Keyring is required to store encrypted patient AI exchanges');
    }

    // 3. Encode with fresh codes for this request. The codebook lives only in this call frame.
    const { request: encoded, codebook } = await encode(input.encodeInput, this.o.presidio, {
      now: this.now(),
      ...(this.o.randomBytes ? { randomBytes: this.o.randomBytes } : {}),
    });

    // 4. Build fixed-order prompt (decision 241): shared opening first, mail part last.
    const messages = buildPromptMessages(input.promptConfig, encoded);

    // 5. C3 fail-closed leak check over the entire outgoing wire payload (model, messages, provider).
    const wirePayload = buildOpenRouterPayload({
      model: input.model,
      messages,
      zeroDataRetention: input.zeroDataRetention,
    });
    const names = [
      ...codebook.values(),
      ...input.encodeInput.parties.flatMap((p) => p.names),
    ];
    const addresses = input.encodeInput.parties.flatMap((p) => p.addresses ?? []);
    const leak = checkLeak(wirePayload, { names, addresses, strict: isPhi });
    const openingHits = findUnsafeOpeningHits(input.promptConfig);
    if (!leak.ok || openingHits.length > 0) {
      const combinedHits = [...new Set([...(leak.ok ? [] : leak.hits), ...openingHits])];
      await this.o.blockLog.record({
        at: this.now().toISOString(),
        strict: isPhi,
        hits: combinedHits,
      });
      return { ok: false, reason: 'leak_blocked', hits: combinedHits };
    }

    // 6. Send to OpenRouter (transport also enforces ZDR).
    const response = await this.o.transport.send({
      model: input.model,
      messages,
      zeroDataRetention: input.zeroDataRetention,
    });

    // 7. Store exact coded wire request (including model, response_format, provider ZDR) and bounded answer.
    const MAX_ANSWER_CHARS = 64 * 1024;
    const oversizedAnswer = response.content.length > MAX_ANSWER_CHARS;
    const boundedAnswer = oversizedAnswer ? response.content.slice(0, MAX_ANSWER_CHARS) : response.content;
    const sentSerialized = JSON.stringify(wirePayload);
    const exchangeId = await this.store.save({
      mailId: input.mailId,
      model: input.model,
      sent: sentSerialized,
      answer: boundedAnswer,
      phi: isPhi,
    });
    if (oversizedAnswer) {
      return { ok: false, reason: 'malformed_answer', exchangeId };
    }

    // 8. Validate closed-question JSON schema.
    const validated = validateModelAnswer(boundedAnswer, input.promptConfig.workspaceTags);
    if (!validated.ok) {
      return { ok: false, reason: 'malformed_answer', exchangeId };
    }

    // 9. Server-side decode using the ephemeral codebook (summary + newSuggestions). Unmatched code -> owner card.
    const decodedSummary = decodeText(validated.answer.summary, codebook, this.spellingMemory);
    if (!decodedSummary.ok) {
      const mismatch = await this.mismatches.recordMismatch({
        mailId: input.mailId,
        sent: sentSerialized,
        answer: response.content,
        unmatchedCode: decodedSummary.unmatchedCode,
        candidates: [...codebook.values()],
        phi: isPhi,
      });
      return { ok: false, reason: 'unmatched_code', exchangeId, mismatch };
    }
    const decodedNewSuggestions: string[] = [];
    for (const suggestionTag of validated.answer.newSuggestions) {
      const decodedTag = decodeText(suggestionTag, codebook, this.spellingMemory);
      if (!decodedTag.ok) {
        const mismatch = await this.mismatches.recordMismatch({
          mailId: input.mailId,
          sent: sentSerialized,
          answer: response.content,
          unmatchedCode: decodedTag.unmatchedCode,
          candidates: [...codebook.values()],
          phi: isPhi,
        });
        return { ok: false, reason: 'unmatched_code', exchangeId, mismatch };
      }
      decodedNewSuggestions.push(decodedTag.text);
    }

    // 10. Return decoded suggestion; `codebook` is now out of scope and never persisted.
    const usageOut: NonNullable<DecodedSuggestion['usage']> = {};
    if (typeof response.usage?.promptTokens === 'number' && Number.isFinite(response.usage.promptTokens) && response.usage.promptTokens >= 0) {
      usageOut.promptTokens = Math.floor(response.usage.promptTokens);
    }
    if (typeof response.usage?.completionTokens === 'number' && Number.isFinite(response.usage.completionTokens) && response.usage.completionTokens >= 0) {
      usageOut.completionTokens = Math.floor(response.usage.completionTokens);
    }
    if (typeof response.usage?.cachedTokens === 'number' && Number.isFinite(response.usage.cachedTokens) && response.usage.cachedTokens >= 0) {
      usageOut.cachedTokens = Math.floor(response.usage.cachedTokens);
    }
    return {
      ok: true,
      suggestion: {
        exchangeId,
        knownTags: validated.answer.knownTags,
        newSuggestions: decodedNewSuggestions,
        action: validated.answer.action,
        summary: decodedSummary.text,
        ...(typeof response.usage?.cachedTokens === 'number' ? { cachedTokens: response.usage.cachedTokens } : {}),
        ...(Object.keys(usageOut).length > 0 ? { usage: usageOut } : {}),
      },
    };
  }
}
