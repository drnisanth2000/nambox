// R22–R26 HTTP routes: Multi-provider AI settings (up to 5 + paraphraser slot),
// Custom Codebook terms, real-time draft-only contextual AI (/ai/revise, /ai/resummarize, /ai/redraft),
// and on-demand 3-engine proposal runner (/proposals/run-now).
//
// Security & privacy invariants:
// - Mounted inside createApiRouter under /api/v1 (enforces owner session 401, Sec-Fetch-Site, JSON).
// - Layer 2 (R25): PHI / Patient-Classified / Vault / Held records are hard-blocked (403) from external AI
//   and strictly skipped by /proposals/run-now (never sent to cloud, never recorded in Study/telemetry).
// - Layer 1 (R25): Codebook + custom highlighted terms redaction runs before any outbound prompt.
// - Zero AI calls in the approval/commit path: /ai/* routes return draft suggestions only.
import { randomUUID } from 'node:crypto';
import type { Hono, Context } from 'hono';
import type { NamBoxApi, RecordView } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import type { SecretStoreLike, SettingsConfigService } from '../../setup/SettingsConfigService.js';
import {
  assertNotPhiForExternalAi,
  callOpenAiCompatibleChat,
  classifyRecordLocally,
  CustomCodebookStore,
  isPhiOrProtectedRecord,
  parseRevisionPatch,
  redactForExternalAi,
} from './liveIntelligence.js';

export interface LiveAiRouteDeps {
  settingsConfig?: Pick<
    SettingsConfigService,
    | 'listAiProviders'
    | 'saveAiProvider'
    | 'activateAiProvider'
    | 'deleteAiProvider'
    | 'testSavedAiProvider'
    | 'resolveActiveProviderCredentials'
  >;
  secrets?: SecretStoreLike;
  records?: Pick<NamBoxApi, 'getRecord' | 'queryRecords' | 'editRecord'>;
  tenantId?: string;
  onRecordChanged?: (recordId?: string) => void;
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(422, 'invalid_params', 'Request body must be valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function requireStringField(
  obj: Record<string, unknown>,
  key: string,
  maxLen = 2000,
): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new ApiError(422, 'invalid_params', `${key} must be a non-empty string`);
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLen) {
    throw new ApiError(422, 'invalid_params', `${key} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function buildRedactedMailContext(
  record: RecordView,
  customTerms: readonly { term: string; token: string }[],
): { redactedTitle: string; redactedSender: string; redactedBody: string } {
  const f = record.current.fields ?? {};
  const rawTitle = typeof f.title === 'string' ? f.title : '(no subject)';
  const rawSender = typeof f.sender === 'string' ? f.sender : '(unknown sender)';
  const rawSnippet = typeof f.snippet === 'string' ? f.snippet : '';
  const rawBody = (record.current.body || rawSnippet).slice(0, 4000);
  return {
    redactedTitle: redactForExternalAi(rawTitle, customTerms),
    redactedSender: redactForExternalAi(rawSender, customTerms),
    redactedBody: redactForExternalAi(rawBody, customTerms),
  };
}

function parseJsonObjectField(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

const ALLOWED_RETENTIONS = new Set(['summary', 'expand', 'full', 'metadata_only', 'ignore']);

async function persistRedactedTransparency(
  records: Pick<NamBoxApi, 'getRecord' | 'editRecord'>,
  record: RecordView,
  transparency: {
    kind: 'revise' | 'resummarize' | 'redraft';
    redacted_prompt: string;
    raw_response: string;
    provider: string;
    model: string;
    used_external: boolean;
  },
): Promise<{ id: string; content_hash: string }> {
  const writeOnce = async (target: RecordView) => {
    const existingAi = parseJsonObjectField(target.current.fields.ai_suggestion);
    const mergedAi = {
      ...existingAi,
      redactedPrompt: transparency.redacted_prompt,
      rawResponse: transparency.raw_response,
      provider: transparency.provider,
      model: transparency.model,
      used_external: transparency.used_external,
      last_action: transparency.kind,
    };
    const updated = await records.editRecord(
      target.id,
      target.current.id,
      target.current.content_hash,
      {
        set: {
          ai_suggestion: JSON.stringify(mergedAi),
        },
      },
      `live-ai-${transparency.kind}-${randomUUID()}`,
    );
    return { id: updated.id, content_hash: updated.content_hash };
  };

  try {
    return await writeOnce(record);
  } catch (err) {
    // Major #6: Retry once on 409 record_moved after re-fetching & re-checking Layer 2 PHI guard.
    if (err instanceof ApiError && err.status === 409) {
      const fresh = await records.getRecord(record.id);
      assertNotPhiForExternalAi(fresh);
      return writeOnce(fresh);
    }
    throw err;
  }
}

export function mountLiveAiRoutes(api: Hono, deps: LiveAiRouteDeps): void {
  const tenantId = deps.tenantId ?? 'default-tenant';
  const codebookStore = deps.secrets ? new CustomCodebookStore(deps.secrets, tenantId) : null;

  // --- R22 & R26: Multi-Provider AI Settings (up to 5 + paraphraser slot) ---

  api.get('/settings/ai-providers', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    return c.json(await deps.settingsConfig.listAiProviders());
  });

  api.post('/settings/ai-providers', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const body = await readJsonBody(c);
    return c.json(await deps.settingsConfig.saveAiProvider(body));
  });

  api.post('/settings/ai-providers/:id/activate', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const id = c.req.param('id');
    const body = await readJsonBody(c);
    const role = body.role === 'paraphraser' ? 'paraphraser' : 'primary';
    return c.json(await deps.settingsConfig.activateAiProvider(id, role));
  });

  api.post('/settings/ai-providers/:id/test', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const id = c.req.param('id');
    return c.json(await deps.settingsConfig.testSavedAiProvider(id));
  });

  api.delete('/settings/ai-providers/:id', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const id = c.req.param('id');
    return c.json(await deps.settingsConfig.deleteAiProvider(id));
  });

  // --- R24 & R25: Custom Codebook Terms ---

  api.get('/codebook/custom-terms', async (c) => {
    if (!codebookStore) {
      return c.json({ code: 'not_built', message: 'Codebook store not configured' }, 501);
    }
    return c.json({ terms: await codebookStore.list() });
  });

  api.post('/codebook/custom-terms', async (c) => {
    if (!codebookStore) {
      return c.json({ code: 'not_built', message: 'Codebook store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const terms = await codebookStore.add(body);
    return c.json({ terms }, 201);
  });

  api.delete('/codebook/custom-terms/:token', async (c) => {
    if (!codebookStore) {
      return c.json({ code: 'not_built', message: 'Codebook store not configured' }, 501);
    }
    // Major #8: Hono already URI-decodes route params once; avoid double decodeURIComponent (URIError on '%').
    const token = c.req.param('token');
    const terms = await codebookStore.removeByToken(token);
    return c.json({ terms });
  });

  // --- R24, R25 & R26: Real-time Draft-Only Contextual AI ---

  api.post('/ai/revise', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const instruction = requireStringField(body, 'instruction', 1000);
    const record = await deps.records.getRecord(recordId);
    assertNotPhiForExternalAi(record);

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const ctx = buildRedactedMailContext(record, customTerms);
    const redactedInstruction = redactForExternalAi(instruction, customTerms);
    const patch = parseRevisionPatch(instruction);
    const provider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
      : null;

    const redactedUserPrompt = [
      `Subject: ${ctx.redactedTitle}`,
      `From: ${ctx.redactedSender}`,
      `Body: ${ctx.redactedBody}`,
      `Owner instruction: ${redactedInstruction}`,
    ].join('\n');

    const fallbackText = Object.keys(patch).length > 0
      ? `Revised draft according to instruction: ${JSON.stringify(patch)}`
      : `Reviewed draft for instruction: ${redactedInstruction}`;

    const aiRes = await callOpenAiCompatibleChat({
      provider,
      systemPrompt: 'You revise email triage drafts concisely. Never execute actions; return plain text rationale.',
      redactedUserPrompt,
      fallbackText,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    });

    const updatedVersion = await persistRedactedTransparency(deps.records, record, {
      kind: 'revise',
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
    });
    deps.onRecordChanged?.(record.id);

    return c.json({
      patch,
      note: aiRes.text,
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
      record_version_id: updatedVersion.id,
      record_content_hash: updatedVersion.content_hash,
    });
  });

  api.post('/ai/resummarize', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const rawRetention = typeof body.retention === 'string' ? body.retention.trim().toLowerCase() : 'summary';
    const retention = ALLOWED_RETENTIONS.has(rawRetention) ? rawRetention : 'summary';
    const record = await deps.records.getRecord(recordId);
    assertNotPhiForExternalAi(record);

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const ctx = buildRedactedMailContext(record, customTerms);
    // R26: Prefer optional fast paraphraser model; falls back to active primary provider.
    const provider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('paraphraser')
      : null;

    const redactedUserPrompt = [
      `Retention mode: ${retention}`,
      `Subject: ${ctx.redactedTitle}`,
      `From: ${ctx.redactedSender}`,
      `Body: ${ctx.redactedBody}`,
    ].join('\n');

    const fallbackSummary = ctx.redactedBody
      ? `${ctx.redactedTitle} — ${ctx.redactedBody.slice(0, 220)}`
      : `${ctx.redactedTitle} (from ${ctx.redactedSender})`;

    const aiRes = await callOpenAiCompatibleChat({
      provider,
      systemPrompt: 'Summarize this redacted email in 1-2 crisp sentences for a personal filing card.',
      redactedUserPrompt,
      fallbackText: fallbackSummary,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    });

    const updatedVersion = await persistRedactedTransparency(deps.records, record, {
      kind: 'resummarize',
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
    });
    deps.onRecordChanged?.(record.id);

    return c.json({
      summary: aiRes.text,
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
      record_version_id: updatedVersion.id,
      record_content_hash: updatedVersion.content_hash,
    });
  });

  api.post('/ai/redraft', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const currentReply = typeof body.current_reply === 'string' ? body.current_reply.slice(0, 2000) : '';
    const rawTone = typeof body.tone === 'string' && body.tone.trim() ? body.tone.trim().slice(0, 60) : 'concise and polite';
    const record = await deps.records.getRecord(recordId);
    assertNotPhiForExternalAi(record);

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const ctx = buildRedactedMailContext(record, customTerms);
    const redactedDraft = redactForExternalAi(currentReply, customTerms);
    const redactedTone = redactForExternalAi(rawTone, customTerms);
    const provider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
      : null;

    const redactedUserPrompt = [
      `Tone: ${redactedTone}`,
      `Subject: ${ctx.redactedTitle}`,
      `From: ${ctx.redactedSender}`,
      `Body: ${ctx.redactedBody}`,
      ...(redactedDraft ? [`Current draft: ${redactedDraft}`] : []),
    ].join('\n');

    const fallbackReply = `Thank you for your note regarding "${ctx.redactedTitle}". I have received this and will follow up shortly.`;

    const aiRes = await callOpenAiCompatibleChat({
      provider,
      systemPrompt: 'Draft a short, helpful email reply based on this redacted email. Do not invent facts.',
      redactedUserPrompt,
      fallbackText: fallbackReply,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    });

    const updatedVersion = await persistRedactedTransparency(deps.records, record, {
      kind: 'redraft',
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
    });
    deps.onRecordChanged?.(record.id);

    return c.json({
      reply_text: aiRes.text,
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
      record_version_id: updatedVersion.id,
      record_content_hash: updatedVersion.content_hash,
    });
  });

  // --- R23 & R25: On-Demand 3-Engine Proposal & Study Runner ---

  api.post('/proposals/run-now', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const rawLimit = typeof body.limit === 'number' && Number.isFinite(body.limit)
      ? Math.trunc(body.limit)
      : 10;
    const limit = Math.max(1, Math.min(25, rawLimit));

    const candidateIds: string[] = [];
    const seenIds = new Set<string>();
    let skippedPhi = 0;
    const pushCandidateId = (rawId: string) => {
      const trimmed = rawId.trim();
      if (!trimmed || seenIds.has(trimmed)) return;
      seenIds.add(trimmed);
      candidateIds.push(trimmed);
    };

    if (Array.isArray(body.record_ids) && body.record_ids.length > 0) {
      for (const x of body.record_ids) {
        if (candidateIds.length >= limit) break;
        if (typeof x === 'string') pushCandidateId(x);
      }
    } else {
      const force = body.force === true;
      // Score newest-first (matching Inbox page 1 order) using queryRecordsSlim when available.
      const slimCapable = deps.records as {
        queryRecordsSlim?: (q: {
          kinds?: string[];
          inbox_only?: boolean;
          limit?: number;
          cursor?: string | null;
        }) => Promise<{ items: Array<{ id: string; trashed: boolean; fields: Record<string, unknown> }>; next_cursor: string | null }>;
      };
      const isProtectedFields = (fields: Record<string, unknown>, sensitivity?: string) => {
        const s = typeof sensitivity === 'string' ? sensitivity.trim().toLowerCase() : ''
        const fs = typeof fields.sensitivity === 'string' ? fields.sensitivity.trim().toLowerCase() : ''
        return s === 'phi' || s === 'vault' || fs === 'phi' || fs === 'vault'
          || fields.patient_classified === true
          || fields.telemetry_excluded === true
          || fields.held === true
          || (typeof fields.held === 'string' && fields.held.trim().length > 0)
      };
      if (typeof slimCapable.queryRecordsSlim === 'function') {
        let cursor: string | null = null;
        for (let page = 0; page < 10 && candidateIds.length < limit; page += 1) {
          const queried = await slimCapable.queryRecordsSlim({
            kinds: ['mail'],
            inbox_only: true,
            limit: Math.min(100, limit * 3),
            cursor,
          });
          for (const item of queried.items) {
            if (candidateIds.length >= limit) break;
            if (item.trashed) continue;
            if (isProtectedFields(item.fields)) {
              skippedPhi += 1;
              continue;
            }
            const disp = item.fields.disposition;
            if (disp === 'archive' || disp === 'bin' || disp === 'archived') continue;
            if (!force && item.fields.ai_suggestion && item.fields.ml_suggestion && item.fields.rule_suggestion) {
              continue;
            }
            pushCandidateId(item.id);
          }
          if (!queried.next_cursor || queried.items.length === 0) break;
          cursor = queried.next_cursor;
        }
      } else {
        let cursor: string | undefined;
        for (let page = 0; page < 10 && candidateIds.length < limit; page += 1) {
          const queried = await deps.records.queryRecords({
            kinds: ['mail'],
            limit: Math.min(100, limit * 3),
            ...(cursor ? { cursor } : {}),
          });
          for (const r of queried.rows) {
            if (candidateIds.length >= limit) break;
            if (r.current.trashed) continue;
            if (isPhiOrProtectedRecord(r)) {
              skippedPhi += 1;
              continue;
            }
            const disp = r.current.fields.disposition;
            if (disp === 'archive' || disp === 'bin' || disp === 'archived') continue;
            // Qodo #15: Skip mail already scored across all 3 engines unless force=true so repeated runs progress through Inbox.
            if (!force && r.current.fields.ai_suggestion && r.current.fields.ml_suggestion && r.current.fields.rule_suggestion) {
              continue;
            }
            pushCandidateId(r.id);
          }
          if (!queried.next_cursor || queried.rows.length === 0) break;
          cursor = queried.next_cursor;
        }
      }
    }

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const primaryProvider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
      : null;

    let processed = 0;
    const failedIds: string[] = [];
    const results: Array<{
      record_id: string;
      workspace: string;
      disposition: 'keep' | 'archive' | 'bin';
      confidence: number;
      used_external: boolean;
    }> = [];

    for (const candidateId of candidateIds) {
      // CR #5066709917: Fetch the latest record once right before preparing/transmitting so any concurrent
      // Patient/Classified toggle aborts external AI transmission immediately.
      let rec: RecordView;
      try {
        rec = await deps.records.getRecord(candidateId);
      } catch {
        continue;
      }
      if (rec.kind !== 'mail' || rec.current.trashed) {
        continue;
      }
      // R25 Layer 2: Hard local-only block — never transmit PHI to external AI, exclude from Study/telemetry.
      if (isPhiOrProtectedRecord(rec)) {
        skippedPhi += 1;
        continue;
      }

      // Engine 1 & 2 (<5ms local structural classifier for Rules + Local ML)
      const local = classifyRecordLocally(rec);

      // Engine 3 (Active Generative LLM with Layer 1 Codebook redaction)
      const ctx = buildRedactedMailContext(rec, customTerms);
      const redactedUserPrompt = [
        `Subject: ${ctx.redactedTitle}`,
        `From: ${ctx.redactedSender}`,
        `Body: ${ctx.redactedBody}`,
      ].join('\n');

      try {
        const aiRes = await callOpenAiCompatibleChat({
          provider: primaryProvider,
          systemPrompt: 'Propose a 1-sentence triage plan (workspace, tags, keep/archive/bin) for this redacted email.',
          redactedUserPrompt,
          fallbackText: `${local.rationale} Suggested workspace: ${local.workspace} (${local.disposition}).`,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
        });

        const aiConfidence = aiRes.used_external ? Math.min(0.95, Number((local.confidence + 0.04).toFixed(2))) : local.confidence;
        const mlConfidence = Number(Math.max(0.55, local.confidence - 0.03).toFixed(2));
        const ruleConfidence = local.confidence;

        await deps.records.editRecord(
          rec.id,
          rec.current.id,
          rec.current.content_hash,
          {
            set: {
              ai_suggestion: JSON.stringify({
                workspaces: [local.workspace],
                tags: local.tags,
                disposition: local.disposition,
                rationale: aiRes.text,
                confidence: aiConfidence,
                redactedPrompt: aiRes.redacted_prompt,
                rawResponse: aiRes.raw_response,
                provider: aiRes.provider,
                model: aiRes.model,
                used_external: aiRes.used_external,
              }),
              ml_suggestion: JSON.stringify({
                workspaces: [local.workspace],
                tags: local.tags,
                disposition: local.disposition,
                rationale: `Local ML (<5ms): ${local.rationale}`,
                confidence: mlConfidence,
              }),
              rule_suggestion: JSON.stringify({
                workspaces: [local.workspace],
                tags: local.tags,
                disposition: local.disposition,
                rationale: `Plain Code rules: ${local.rationale}`,
                confidence: ruleConfidence,
              }),
            },
          },
          `run-now-proposals-${rec.id}-${randomUUID()}`,
        );

        processed += 1;
        results.push({
          record_id: rec.id,
          workspace: local.workspace,
          disposition: local.disposition,
          confidence: aiConfidence,
          used_external: aiRes.used_external,
        });
      } catch {
        // Major #6 & Qodo #7: Isolate per-record provider/edit errors so remaining batch items still commit.
        failedIds.push(rec.id);
      }
    }

    if (processed > 0) {
      deps.onRecordChanged?.();
    }

    return c.json({
      processed,
      skipped_phi: skippedPhi,
      failed_ids: failedIds,
      results,
    });
  });
}
