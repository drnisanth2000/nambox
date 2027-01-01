// R22–R26 & Round-3 (R3-06..R3-11, R3-21) HTTP routes:
// - Multi-provider AI settings (up to 5 + paraphraser + decision slot + patient_local_only)
// - Hardened per-request RAM-only Codebook & Decode-Back (Channel A vs Channel B)
// - Editable prompt + strict C3 leak guard (422 leak_blocked)
// - Structured JSON AI Brain (/ai/revise, /ai/resummarize, /ai/redraft, /proposals/run-now)
// - Frozen V2-01 Clinical Patient Scrubber (Presidio + HIPAA-18 + strict C3, fail-closed 503/422)
// - 4-tier SmartRouter winning_engine + approve-time Local ML training (/ml/train-approved)
// - Async 10-25 batch runner with per-tenant single-flight lock + /proposals/unscored-count
// - Recipient Profiles integration (D18)
import { randomUUID } from 'node:crypto';
import type { Hono, Context } from 'hono';
import type { MailChoice, NamBoxApi, RecordView } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import {
  extractStructuralFeatures,
  StructuralClassifier,
} from '../../ml/index.js';
import type { RulesEvaluator } from '../../router/smartRouter.js';
import { buildRuleMailInput } from '../../rules/matcher.js';
import {
  matchRecipientProfile,
  type MatchedRecipientProfile,
  type ResolvedAiProviderCredentials,
  type SecretStoreLike,
  type SettingsConfigService,
  type TaxonomyConfig,
} from '../../setup/SettingsConfigService.js';
import type { TaxonomyService } from '../../setup/TaxonomyService.js';
import type { RollingContextService } from '../../context/rollingContext.js';
import type { TemplateMatchResult, TemplateParserService } from '../../parser/index.js';
import type { StoryService } from '../../stories/index.js';
import type { BudgetService } from '../../study/budget.js';
import { checkLeak } from '../leak/leak.js';
import {
  buildPatientCaseQuestion,
  ownerViewToPatientMailInput,
  type Deidentifier,
  type OwnerPatientView,
  type PatientMailInput,
} from '../patient/index.js';
import { LiveCodebook } from './liveCodebook.js';
import {
  callOpenAiCompatibleChat,
  classifyRecordLocally,
  CustomCodebookStore,
  isHardBlockedVaultOrHeldRecord,
  isPatientClassifiedRecord,
  isPhiOrProtectedRecord,
  parseRevisionPatch,
  PhiLocalOnlyError,
  type CustomCodebookTerm,
} from './liveIntelligence.js';
import {
  buildUntrustedEmailPrompt,
  composeRedraftSystemPrompt,
  composeResummarizeSystemPrompt,
  composeReviseSystemPrompt,
  composeTriageSystemPrompt,
  DEFAULT_AI_PROMPTS,
  REDRAFT_SYSTEM_PROMPT,
  RESUMMARIZE_SYSTEM_PROMPT,
  REVISE_SYSTEM_PROMPT,
  type AiPromptsConfig,
} from './prompts.js';
import {
  clampProposalToTaxonomy,
  RedraftOutputSchema,
  RevisePatchSchema,
  stripThinkAndFences,
  StructuredProposalOutputSchema,
  type StructuredProposalOutput,
} from './schemas.js';

export type WinningEngine = 'plain_code' | 'local_ml' | 'decision_model' | 'generative_llm';

export class LeakBlockedError extends Error {
  readonly status = 422 as const;
  readonly code = 'leak_blocked' as const;

  constructor(
    message = 'Edited prompt still contains sensitive text — code or remove it before sending to AI.',
  ) {
    super(message);
    this.name = 'LeakBlockedError';
  }
}

export interface LiveAiRouteDeps {
  settingsConfig?: Pick<
    SettingsConfigService,
    | 'listAiProviders'
    | 'saveAiProvider'
    | 'activateAiProvider'
    | 'deleteAiProvider'
    | 'testSavedAiProvider'
    | 'resolveActiveProviderCredentials'
  > & Partial<Pick<
    SettingsConfigService,
    'getPatientLocalOnly' | 'setPatientLocalOnly' | 'getTaxonomyConfig' | 'getAiPromptsConfig'
  >>;
  taxonomy?: Pick<TaxonomyService, 'getTaxonomyConfig'>;
  secrets?: SecretStoreLike;
  records?: Pick<NamBoxApi, 'getRecord' | 'queryRecords' | 'editRecord'>;
  budgets?: Pick<BudgetService, 'trySpend'>;
  classifier?: StructuralClassifier;
  rules?: RulesEvaluator;
  deidentifier?: Deidentifier;
  readPatientView?: (recordId: string) => Promise<OwnerPatientView>;
  rollingContext?: Pick<RollingContextService, 'buildForMail'>;
  stories?: Pick<StoryService, 'listOpenStoryHints'>;
  templateParser?: Pick<TemplateParserService, 'matchMail'>;
  shadowMode?: boolean;
  tenantId?: string;
  onRecordChanged?: (recordId?: string) => void;
  onProposalsProgress?: () => void;
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

interface BatchRunState {
  jobId: string;
  running: boolean;
  processed: number;
  total: number;
}

const DEFAULT_ALLOWED_EMAIL_LABELS = ['INBOX', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH'];
const MAX_EDITED_PROMPT_CHARS = 8_000;
const ALLOWED_RETENTIONS = new Set(['summary', 'expand', 'full', 'metadata_only', 'ignore']);
const ALLOWED_INTENTS = new Set(['thanks', 'confirm', 'decline_politely', 'ask_details']);
const ML_SHORT_CIRCUIT_THRESHOLD = 0.85;
const DM_SHORT_CIRCUIT_THRESHOLD = 0.85;
const CLOUD_CALL_ESTIMATE_USD = 0.002;

const SAFE_STORY_DOMAIN_NOUNS = new Set([
  'motor', 'policy', 'renewal', 'office', 'lease', 'tax', 'filing', 'story', 'solar', 'panel',
  'installation', 'home', 'loan', 'car', 'vehicle', 'insurance', 'claim', 'invoice', 'receipt',
  'order', 'delivery', 'shipment', 'travel', 'flight', 'hotel', 'booking', 'visa', 'passport',
  'school', 'college', 'tuition', 'fee', 'fees', 'bank', 'account', 'statement', 'credit', 'card',
  'utility', 'electricity', 'power', 'water', 'internet', 'broadband', 'fiber', 'mobile', 'phone',
  'rent', 'maintenance', 'repair', 'service', 'warranty', 'refund', 'subscription', 'membership',
  'annual', 'monthly', 'quarterly', 'billing', 'payment', 'transfer', 'vendor', 'contract',
  'agreement', 'quote', 'estimate', 'project', 'proposal', 'deal', 'license', 'registration',
  'certificate', 'endorsement', 'update', 'notice', 'follow', 'up', 'general', 'energy',
  'properties', 'logistics', 'portal', 'concurrent', 'link', 'normal', 'protected', 'hosting',
  'cloud', 'server', 'domain', 'support', 'ticket', 'case', 'audit', 'compliance', 'return',
  'gst', 'tds', 'itr', 'fy', 'bills', 'personal', 'finance', 'operations', 'education', 'business',
  'apex', 'metro', 'sungrid', 'acme', 'cloudhost', 'powerco', 'fibernet', 'alphabank', 'hostcap', 'zoho',
]);

const HONORIFIC_NAME_RE = /\b(?:mr|mrs|ms|miss|shri|smt|dr|prof)\.?\s+[A-Z][a-z]{1,24}\b/;
const TITLE_CASE_PAIR_RE = /\b([A-Z][a-z]{1,24})\s+([A-Z][a-z]{1,24})\b/g;

function containsLikelyPersonalName(text: string): boolean {
  if (!text) return false;
  if (HONORIFIC_NAME_RE.test(text)) return true;
  TITLE_CASE_PAIR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TITLE_CASE_PAIR_RE.exec(text)) !== null) {
    const w1 = m[1]!.toLowerCase();
    const w2 = m[2]!.toLowerCase();
    if (!SAFE_STORY_DOMAIN_NOUNS.has(w1) || !SAFE_STORY_DOMAIN_NOUNS.has(w2)) {
      return true;
    }
  }
  return false;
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

function parseOptionalEditedPrompt(body: Record<string, unknown>): string | undefined {
  if (body.edited_prompt === undefined) return undefined;
  if (typeof body.edited_prompt !== 'string') {
    throw new ApiError(422, 'invalid_params', 'edited_prompt must be a string');
  }
  if (body.edited_prompt.length > MAX_EDITED_PROMPT_CHARS) {
    throw new ApiError(
      422,
      'invalid_params',
      `edited_prompt must be at most ${MAX_EDITED_PROMPT_CHARS} characters`,
    );
  }
  return body.edited_prompt.trim();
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

function extractSenderIdentity(senderRaw: string): { names: string[]; addresses: string[] } {
  const names: string[] = [];
  const addresses: string[] = [];
  const trimmed = senderRaw.trim();
  if (!trimmed) return { names, addresses };
  const angle = /<([^<>]+)>/.exec(trimmed);
  if (angle) {
    const addr = angle[1]?.trim();
    if (addr) addresses.push(addr);
    const display = trimmed.slice(0, angle.index).trim().replace(/^["']|["']$/g, '');
    if (display && display.length >= 2) names.push(display);
  } else if (trimmed.includes('@')) {
    addresses.push(trimmed);
  } else {
    names.push(trimmed);
  }
  return { names, addresses };
}

function isLocalProviderUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) return true;
    if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h)) return true;
    return false;
  } catch {
    return false;
  }
}

function getMailFields(record: RecordView): {
  title: string;
  sender: string;
  body: string;
  deliveredTo: string | null;
  to: string | string[] | null;
  cc: string | string[] | null;
  hasPdf: boolean;
  dept: string | null;
} {
  const f = record.current.fields ?? {};
  const title = typeof f.title === 'string' ? f.title : '(no subject)';
  const sender = typeof f.sender === 'string' ? f.sender : '(unknown sender)';
  const snippet = typeof f.snippet === 'string' ? f.snippet : '';
  const body = (record.current.body || snippet).slice(0, 4000);
  const deliveredTo = typeof f.delivered_to === 'string' ? f.delivered_to : null;
  const to = typeof f.to === 'string' || Array.isArray(f.to) ? (f.to as string | string[]) : null;
  const cc = typeof f.cc === 'string' || Array.isArray(f.cc) ? (f.cc as string | string[]) : null;
  const hasPdf = f.has_pdf === true
    || f.has_pdf_attachment === true
    || (Array.isArray(f.attachments) && f.attachments.some((a) => typeof a === 'object' && a !== null && String((a as Record<string, unknown>).mime ?? '').toLowerCase().includes('pdf')));
  const dept = typeof f.department === 'string' ? f.department : null;
  return { title, sender, body, deliveredTo, to, cc, hasPdf, dept };
}

function recordToPatientMailInput(record: RecordView): PatientMailInput {
  const m = getMailFields(record);
  const id = extractSenderIdentity(m.sender);
  const receivedAt = typeof record.current.fields?.received_at === 'string'
    ? record.current.fields.received_at
    : undefined;
  return {
    subject: m.title,
    body: m.body,
    from: {
      ...(id.names[0] ? { name: id.names[0] } : {}),
      ...(id.addresses[0] ? { address: id.addresses[0] } : {}),
    },
    ...(receivedAt ? { receivedAt } : {}),
  };
}

function isAlreadyScoredExternally(fields: Record<string, unknown>): boolean {
  const ai = parseJsonObjectField(fields.ai_suggestion);
  return ai.used_external === true;
}

function buildDeterministicRedraft(
  title: string,
  intent: string | undefined,
  instruction: string | undefined,
): { reply_text: string; subject_hint: string } {
  const cleanTitle = title.replace(/^(?:re:\s*)+/i, '').trim() || 'your message';
  const subject_hint = `Re: ${cleanTitle}`;
  if (intent === 'thanks') {
    return {
      reply_text: `Thank you for your note regarding "${cleanTitle}". I appreciate the update.`,
      subject_hint,
    };
  }
  if (intent === 'confirm') {
    return {
      reply_text: `Thank you for your email regarding "${cleanTitle}". Confirmed on my end — please proceed.`,
      subject_hint,
    };
  }
  if (intent === 'decline_politely') {
    return {
      reply_text: `Thank you for reaching out regarding "${cleanTitle}". Unfortunately, I will not be able to take this forward at this time. Appreciate your understanding.`,
      subject_hint,
    };
  }
  if (intent === 'ask_details') {
    return {
      reply_text: `Thank you for your message regarding "${cleanTitle}". Could you please share a few more details so I can review and respond?`,
      subject_hint,
    };
  }
  if (instruction && instruction.trim()) {
    const patch = parseRevisionPatch(instruction, cleanTitle);
    if (typeof patch.reply_draft === 'string' && patch.reply_draft) {
      return { reply_text: patch.reply_draft, subject_hint };
    }
  }
  return {
    reply_text: `Thank you for your note regarding "${cleanTitle}". I have received this and will follow up shortly.`,
    subject_hint,
  };
}

const HISTORICAL_CONTEXT_BLOCK_RE = /<HISTORICAL_CONTEXT_DATA>[\s\S]*?<\/HISTORICAL_CONTEXT_DATA>\s*/gi;

function stripHistoricalContextBlock(prompt: string): string {
  return prompt.replace(HISTORICAL_CONTEXT_BLOCK_RE, '').trim();
}

function detectContextLayersInPrompt(prompt: string): string[] {
  const match = /<HISTORICAL_CONTEXT_DATA>([\s\S]*?)<\/HISTORICAL_CONTEXT_DATA>/i.exec(prompt);
  if (!match?.[1]) return [];
  const inner = match[1];
  const layers: string[] = [];
  for (const layer of ['A', 'B', 'C', 'D'] as const) {
    if (inner.includes(`[Layer ${layer} -`)) {
      layers.push(layer);
    }
  }
  return layers;
}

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
    context_layers_used?: string[];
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
      context_layers_used: transparency.context_layers_used ?? [],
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
    if (err instanceof ApiError && err.status === 409) {
      const fresh = await records.getRecord(record.id);
      if (isPhiOrProtectedRecord(fresh)) throw new PhiLocalOnlyError();
      return writeOnce(fresh);
    }
    throw err;
  }
}

function isQuickCaptureRecord(record: RecordView): boolean {
  const f = record.current.fields ?? {};
  if (f.source === 'quick_capture' || f.record_kind === 'capture') return true;
  if (record.kind === 'note') {
    const rk = typeof f.record_kind === 'string' ? f.record_kind.trim().toLowerCase() : '';
    return rk === '' || rk === 'capture';
  }
  return false;
}

export function mountLiveAiRoutes(api: Hono, deps: LiveAiRouteDeps): void {
  const tenantId = deps.tenantId ?? 'default-tenant';
  const codebookStore = deps.secrets ? new CustomCodebookStore(deps.secrets, tenantId) : null;
  const classifier = deps.classifier ?? new StructuralClassifier();
  const batchRunsByTenant = new Map<string, BatchRunState>();

  const loadTaxonomy = async (): Promise<TaxonomyConfig | null> => {
    if (deps.taxonomy) return deps.taxonomy.getTaxonomyConfig();
    if (deps.settingsConfig?.getTaxonomyConfig) return deps.settingsConfig.getTaxonomyConfig();
    return null;
  };

  const loadAiPrompts = async (): Promise<AiPromptsConfig> => {
    if (deps.settingsConfig?.getAiPromptsConfig) {
      return deps.settingsConfig.getAiPromptsConfig(tenantId);
    }
    return { ...DEFAULT_AI_PROMPTS };
  };

  const getPatientLocalOnly = async (): Promise<boolean> => {
    if (deps.settingsConfig?.getPatientLocalOnly) {
      return deps.settingsConfig.getPatientLocalOnly();
    }
    return false;
  };

  const verifyEditedPromptOrThrow = (
    codebook: LiveCodebook,
    editedPrompt: string,
    rawSender: string,
  ): string => {
    // Register any previously minted [NB_...] tokens in the edited prompt as valid passthrough markers
    // so re-runs don't falsely trigger decode_mismatch.
    codebook.registerPassthroughTokens(editedPrompt);
    // Re-redact edited_prompt with LiveCodebook + custom terms while preserving existing valid tokens.
    const reRedacted = codebook.encode(editedPrompt, { preserveExistingTokens: true });
    const senderId = extractSenderIdentity(rawSender);
    const tracked = codebook.getTrackedLeakSeed();
    const leak = checkLeak(reRedacted, {
      names: [...senderId.names, ...tracked.names],
      addresses: [...senderId.addresses, ...tracked.addresses],
      strict: true,
    });
    if (!leak.ok) {
      throw new LeakBlockedError();
    }
    return reRedacted;
  };

  const handlePatientAiRequest = async (
    c: Context,
    record: RecordView,
    kind: 'revise' | 'resummarize' | 'redraft',
    opts: { instruction?: string; retention?: string; intent?: string; tone?: string },
  ) => {
    const localOnly = await getPatientLocalOnly();
    const mail = getMailFields(record);

    if (localOnly) {
      // D12: Strictly local-only deterministic template; zero external network calls, never persist plaintext patient drafts.
      if (kind === 'revise') {
        const patch = parseRevisionPatch(opts.instruction ?? '');
        const assistant_note = Object.keys(patch).length > 0
          ? `Local-only Patient draft update: ${JSON.stringify(patch)}`
          : 'Patient mail is set to local-only mode. No external AI call was made.';
        return c.json({
          assistant_note,
          note: assistant_note,
          patch,
          proposed_new_taxonomy: { tags: [], nb_labels: [] },
          redacted_prompt: '',
          raw_response: JSON.stringify({ mode: 'patient_local_only' }),
          decode_mismatch: false,
          provider: 'Local deterministic fallback',
          model: 'local/patient-template',
          used_external: false,
          local_only: true,
        });
      }
      if (kind === 'resummarize') {
        return c.json({
          summary: opts.retention === 'ignore'
            ? ''
            : 'Patient / Classified record (local-only mode enabled — no external summary generated).',
          redacted_prompt: '',
          raw_response: JSON.stringify({ mode: 'patient_local_only' }),
          provider: 'Local deterministic fallback',
          model: 'local/patient-template',
          used_external: false,
          local_only: true,
        });
      }
      const det = buildDeterministicRedraft('your clinical inquiry', opts.intent, opts.instruction);
      return c.json({
        reply_text: det.reply_text,
        subject_hint: det.subject_hint,
        redacted_prompt: '',
        raw_response: JSON.stringify({ mode: 'patient_local_only' }),
        decode_mismatch: false,
        provider: 'Local deterministic fallback',
        model: 'local/patient-template',
        used_external: false,
        local_only: true,
      });
    }

    // Frozen V2-01: Route Patient mail EXCLUSIVELY through Presidio + HIPAA-18 + strict C3.
    // Fail closed (503 if Presidio unavailable, 422 if any identifier remains — NEVER fall back to basic regex).
    if (!deps.deidentifier) {
      return c.json(
        {
          code: 'presidio_unavailable',
          message: 'Presidio clinical scrubber is unavailable — refusing to send Patient / Classified mail externally.',
        },
        503,
      );
    }

    const patientInput = deps.readPatientView
      ? ownerViewToPatientMailInput(await deps.readPatientView(record.id))
      : recordToPatientMailInput(record);
    const built = await buildPatientCaseQuestion(patientInput, { deidentifier: deps.deidentifier });
    if (!built.ok) {
      if (built.causes.includes('presidio_error')) {
        return c.json(
          {
            code: 'presidio_unavailable',
            message: 'Presidio clinical scrubber failed — refusing to send Patient / Classified mail externally.',
            causes: built.causes,
          },
          503,
        );
      }
      return c.json(
        {
          code: 'phi_scrub_failed',
          message: built.reason,
          causes: built.causes,
        },
        422,
      );
    }

    // Run Presidio + strict C3 leak check on owner instruction/tone before appending to de-identified clinical case prompt.
    const checkPatientOwnerText = async (
      rawText: string,
      fieldLabel: 'Instruction' | 'Tone',
    ): Promise<Response | null> => {
      let deid: { text: string; detectedNames?: readonly string[] | undefined };
      try {
        deid = await deps.deidentifier!.deidentify(rawText);
      } catch {
        return c.json(
          {
            code: 'presidio_unavailable',
            message: 'Presidio clinical scrubber failed — refusing to send Patient / Classified mail externally.',
          },
          503,
        );
      }
      if ((deid.detectedNames && deid.detectedNames.length > 0) || deid.text !== rawText) {
        return c.json(
          {
            code: 'leak_blocked',
            message: `${fieldLabel} contains sensitive patient or personal text — remove it before sending to AI.`,
          },
          422,
        );
      }
      const leak = checkLeak(rawText, built.leakContext);
      if (!leak.ok) {
        return c.json(
          {
            code: 'leak_blocked',
            message: `${fieldLabel} contains sensitive patient or personal text — remove it before sending to AI.`,
          },
          422,
        );
      }
      return null;
    };

    const extraOwnerLines: string[] = [];
    if (opts.instruction?.trim()) {
      const blocked = await checkPatientOwnerText(opts.instruction.trim(), 'Instruction');
      if (blocked) return blocked;
      extraOwnerLines.push(`Owner instruction: ${opts.instruction.trim()}`);
    }
    if (opts.intent?.trim()) {
      extraOwnerLines.push(`Intent: ${opts.intent.trim()}`);
    }
    if (opts.tone?.trim()) {
      const blocked = await checkPatientOwnerText(opts.tone.trim(), 'Tone');
      if (blocked) return blocked;
      extraOwnerLines.push(`Tone: ${opts.tone.trim()}`);
    }

    const casePrompt = [
      `Demographics: age=${built.question.ageBand}, sex=${built.question.sex}`,
      `Clinical question: ${built.question.question}`,
      `De-identified clinical statements: ${built.question.clinicalSentences.join(' ')}`,
      `Disclaimer: ${built.question.label}`,
      ...extraOwnerLines,
    ].join('\n');

    const finalPromptLeak = checkLeak(casePrompt, built.leakContext);
    if (!finalPromptLeak.ok) {
      return c.json(
        {
          code: 'leak_blocked',
          message: 'Composed patient prompt still contains sensitive text — refusing to send externally.',
        },
        422,
      );
    }

    const providerRole = kind === 'resummarize' ? 'paraphraser' : 'primary';
    const provider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials(providerRole)
      : null;

    if (kind === 'resummarize' && opts.retention === 'ignore') {
      return c.json({
        summary: '',
        redacted_prompt: '',
        raw_response: '',
        provider: 'Local deterministic fallback',
        model: 'local/ignore',
        used_external: false,
      });
    }

    const aiRes = await callOpenAiCompatibleChat({
      provider,
      systemPrompt: kind === 'resummarize'
        ? RESUMMARIZE_SYSTEM_PROMPT
        : kind === 'redraft'
          ? REDRAFT_SYSTEM_PROMPT
          : REVISE_SYSTEM_PROMPT,
      redactedUserPrompt: casePrompt,
      fallbackText: built.question.clinicalSentences.join(' '),
      responseFormatJson: kind !== 'resummarize',
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    });

    // Never store unencrypted plaintext patient drafts in record_versions.fields.
    if (kind === 'resummarize') {
      return c.json({
        summary: aiRes.text,
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
      });
    }
    if (kind === 'redraft') {
      const det = buildDeterministicRedraft('your clinical inquiry', opts.intent, opts.instruction);
      let reply_text = det.reply_text;
      let subject_hint = det.subject_hint;
      if (aiRes.used_external) {
        try {
          const parsed = RedraftOutputSchema.safeParse(JSON.parse(stripThinkAndFences(aiRes.text)));
          if (parsed.success) {
            reply_text = parsed.data.reply_text;
            if (parsed.data.subject_hint) subject_hint = parsed.data.subject_hint;
          } else {
            reply_text = aiRes.text;
          }
        } catch {
          reply_text = aiRes.text;
        }
      }
      return c.json({
        reply_text,
        subject_hint,
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        decode_mismatch: false,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
      });
    }
    const fallbackPatch = parseRevisionPatch(opts.instruction ?? '');
    let patch: Record<string, unknown> = fallbackPatch;
    let assistant_note = aiRes.text;
    let proposed_new_taxonomy: { tags: string[]; nb_labels: string[] } = { tags: [], nb_labels: [] };
    if (aiRes.used_external) {
      try {
        const parsed = RevisePatchSchema.safeParse(JSON.parse(stripThinkAndFences(aiRes.text)));
        if (parsed.success) {
          assistant_note = parsed.data.assistant_note;
          patch = { ...fallbackPatch, ...parsed.data.patch };
          proposed_new_taxonomy = {
            tags: parsed.data.proposed_new_taxonomy?.tags ?? [],
            nb_labels: parsed.data.proposed_new_taxonomy?.nb_labels ?? [],
          };
        }
      } catch {
        // Keep fallbackPatch + plain assistant_note
      }
    }
    void mail;
    return c.json({
      assistant_note,
      note: assistant_note,
      patch,
      proposed_new_taxonomy,
      redacted_prompt: aiRes.redacted_prompt,
      raw_response: aiRes.raw_response,
      decode_mismatch: false,
      provider: aiRes.provider,
      model: aiRes.model,
      used_external: aiRes.used_external,
    });
  };

  // --- R22, R26, R3-09, R3-10: Multi-Provider AI Settings ---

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

  api.post('/settings/ai-providers/patient-policy', async (c) => {
    if (!deps.settingsConfig?.setPatientLocalOnly) {
      return c.json({ code: 'not_built', message: 'AI provider patient policy not configured' }, 501);
    }
    const body = await readJsonBody(c);
    if (typeof body.patient_local_only !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'patient_local_only must be a boolean');
    }
    return c.json(await deps.settingsConfig.setPatientLocalOnly(body.patient_local_only));
  });

  api.post('/settings/ai-providers/:id/activate', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const id = c.req.param('id');
    const body = await readJsonBody(c);
    const role = body.role === 'paraphraser'
      ? 'paraphraser'
      : body.role === 'decision'
        ? 'decision'
        : 'primary';
    return c.json(await deps.settingsConfig.activateAiProvider(id, role));
  });

  api.post('/settings/ai-providers/:id/decision', async (c) => {
    if (!deps.settingsConfig) {
      return c.json({ code: 'not_built', message: 'AI provider settings not configured' }, 501);
    }
    const id = c.req.param('id');
    return c.json(await deps.settingsConfig.activateAiProvider(id, 'decision'));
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

  // --- R24, R25 & R3-06: Custom Codebook Terms ---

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
    const token = c.req.param('token');
    const terms = await codebookStore.removeByToken(token);
    return c.json({ terms });
  });

  // --- R3-10: Approve-Time Structural Local ML Training (Zero-PII, Non-PHI only) ---

  api.post('/ml/train-approved', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const record = await deps.records.getRecord(recordId);

    // Strictly exclude PHI / Patient / Vault / Held records from ML training.
    if (isPhiOrProtectedRecord(record)) {
      return c.json({ trained: false, reason: 'phi_excluded', total_examples: classifier.exampleCount });
    }

    const taxonomy = await loadTaxonomy();
    const mail = getMailFields(record);
    const matchedProfile = matchRecipientProfile(taxonomy?.recipient_profiles, {
      deliveredTo: mail.deliveredTo,
      to: mail.to,
      cc: mail.cc,
    });

    const features = extractStructuralFeatures({
      sender: mail.sender,
      subject: mail.title,
      hasPdf: mail.hasPdf,
      dept: mail.dept,
      phi: false,
      ...(matchedProfile ? { recipientProfileId: matchedProfile.profile.id } : {}),
    });

    const allowedDispositions = new Set(['keep', 'archive', 'reply', 'bin', 'trash', 'unsubscribe']);
    let rawDisp: string | null = null;
    if (body.disposition !== undefined && body.disposition !== null) {
      if (typeof body.disposition !== 'string') {
        throw new ApiError(422, 'invalid_params', 'disposition must be a valid string');
      }
      const normalized = body.disposition.trim().toLowerCase();
      if (!allowedDispositions.has(normalized)) {
        throw new ApiError(
          422,
          'invalid_params',
          'disposition must be one of keep, archive, reply, bin, trash, or unsubscribe',
        );
      }
      rawDisp = normalized;
    }

    const action: MailChoice['action'] =
      rawDisp === 'keep' ? 'keep'
        : rawDisp === 'archive' ? 'archive'
          : rawDisp === 'reply' ? 'reply'
            : rawDisp === 'bin' || rawDisp === 'trash' || rawDisp === 'unsubscribe' ? 'trash'
              : null;

    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string'))) {
      throw new ApiError(422, 'invalid_params', 'tags must be an array of strings');
    }

    const tags: string[] = [];
    if (typeof body.workspace === 'string' && body.workspace.trim()) {
      const wsSlug = body.workspace.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
      if (wsSlug) {
        tags.push(`ws_${wsSlug}`.slice(0, 32));
      }
    }
    if (Array.isArray(body.tags)) {
      for (const t of body.tags as string[]) {
        const tagSlug = t.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
        if (tagSlug) {
          tags.push(`tag_${tagSlug}`.slice(0, 32));
        }
      }
    }

    if (tags.length === 0 && action === null) {
      throw new ApiError(
        422,
        'invalid_params',
        'At least one workspace/tag or valid disposition is required to train Local ML',
      );
    }

    classifier.train(features, { tags, action });
    return c.json({ trained: true, total_examples: classifier.exampleCount });
  });

  // --- R3-06, R3-07, R3-08, R3-09: Real-time Draft-Only Contextual AI ---

  api.post('/ai/revise', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const instruction = requireStringField(body, 'instruction', 1000);
    const editedPrompt = parseOptionalEditedPrompt(body);
    const includeRollingContext = body.include_rolling_context !== false;
    const record = await deps.records.getRecord(recordId);

    if (isHardBlockedVaultOrHeldRecord(record)) {
      throw new PhiLocalOnlyError();
    }
    if (isPatientClassifiedRecord(record)) {
      return handlePatientAiRequest(c, record, 'revise', { instruction });
    }

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const taxonomy = await loadTaxonomy();
    const aiPrompts = await loadAiPrompts();
    const ownerGuidance = isQuickCaptureRecord(record)
      ? aiPrompts.quick_capture_prompt
      : aiPrompts.email_prompt;
    const mail = getMailFields(record);
    const matchedProfile = matchRecipientProfile(taxonomy?.recipient_profiles, {
      deliveredTo: mail.deliveredTo,
      to: mail.to,
      cc: mail.cc,
    });

    const codebook = new LiveCodebook({ customTerms, recipientProfile: matchedProfile });
    try {
      const redactedTitle = codebook.encode(mail.title);
      const redactedSender = codebook.encode(mail.sender);
      const redactedBody = codebook.encode(mail.body);
      const redactedInstruction = codebook.encode(instruction);

      let historicalContextBlock = '';
      let contextLayersUsed: string[] = [];
      if (includeRollingContext && deps.rollingContext) {
        const rolling = await deps.rollingContext.buildForMail({ mailRecord: record, codebook });
        historicalContextBlock = rolling.contextBlock;
        contextLayersUsed = [...rolling.layersUsed];
      }

      const defaultPrompt = buildUntrustedEmailPrompt({
        redactedTitle,
        redactedSender,
        redactedBody,
        ownerGuidance,
        recipientContextLine: codebook.getRecipientContextLine(),
        ...(historicalContextBlock ? { historicalContextBlock } : {}),
        extraLines: [`Owner instruction: ${redactedInstruction}`],
      });

      let finalRedactedPrompt: string;
      if (editedPrompt !== undefined) {
        const candidatePrompt = includeRollingContext
          ? editedPrompt
          : stripHistoricalContextBlock(editedPrompt);
        try {
          finalRedactedPrompt = verifyEditedPromptOrThrow(codebook, candidatePrompt, mail.sender);
        } catch (err) {
          if (err instanceof LeakBlockedError) {
            return c.json({ code: err.code, message: err.message }, 422);
          }
          throw err;
        }
        contextLayersUsed = includeRollingContext ? detectContextLayersInPrompt(finalRedactedPrompt) : [];
      } else {
        finalRedactedPrompt = defaultPrompt;
      }

      const deterministicPatch = parseRevisionPatch(instruction, redactedTitle);
      const provider = deps.settingsConfig
        ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
        : null;

      const fallbackNote = Object.keys(deterministicPatch).length > 0
        ? `Revised draft according to instruction: ${JSON.stringify(deterministicPatch)}`
        : `Reviewed draft for instruction: ${redactedInstruction}`;

      const aiRes = await callOpenAiCompatibleChat({
        provider,
        systemPrompt: composeReviseSystemPrompt(aiPrompts.system_prompt),
        redactedUserPrompt: finalRedactedPrompt,
        fallbackText: fallbackNote,
        responseFormatJson: true,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      });

      let rawAssistantNote = aiRes.text;
      let patch: Record<string, unknown> = { ...deterministicPatch };
      let proposed_new_taxonomy: { tags: string[]; nb_labels: string[] } = { tags: [], nb_labels: [] };

      if (aiRes.used_external) {
        try {
          const parsedJson: unknown = JSON.parse(stripThinkAndFences(aiRes.text));
          const validated = RevisePatchSchema.safeParse(parsedJson);
          if (validated.success) {
            rawAssistantNote = validated.data.assistant_note;
            patch = { ...deterministicPatch, ...validated.data.patch };
            proposed_new_taxonomy = {
              tags: validated.data.proposed_new_taxonomy?.tags ?? [],
              nb_labels: validated.data.proposed_new_taxonomy?.nb_labels ?? [],
            };
          }
        } catch {
          // Non-JSON response: keep deterministicPatch + decoded plain text note
        }
      }

      // Channel A decode-back (owner-visible fields only; Channel B stays strictly redacted)
      let decodeMismatch = false;
      const decodedNote = codebook.decodeOwnerText(rawAssistantNote);
      if (decodedNote.hasUnknownTokens) decodeMismatch = true;

      for (const fieldKey of ['plan_sentence', 'summary', 'reply_draft'] as const) {
        if (typeof patch[fieldKey] === 'string') {
          const dec = codebook.decodeOwnerText(patch[fieldKey] as string);
          patch[fieldKey] = dec.text;
          if (dec.hasUnknownTokens) decodeMismatch = true;
        }
      }

      const updatedVersion = await persistRedactedTransparency(deps.records, record, {
        kind: 'revise',
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
        context_layers_used: contextLayersUsed,
      });
      deps.onRecordChanged?.(record.id);

      return c.json({
        assistant_note: decodedNote.text,
        note: decodedNote.text,
        patch,
        proposed_new_taxonomy,
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        decode_mismatch: decodeMismatch,
        context_layers_used: contextLayersUsed,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
        record_version_id: updatedVersion.id,
        record_content_hash: updatedVersion.content_hash,
      });
    } finally {
      codebook.wipe();
    }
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

    if (isHardBlockedVaultOrHeldRecord(record)) {
      throw new PhiLocalOnlyError();
    }
    if (isPatientClassifiedRecord(record)) {
      return handlePatientAiRequest(c, record, 'resummarize', { retention });
    }

    // R3-08: 0 LLM calls when retention === 'ignore'.
    if (retention === 'ignore') {
      return c.json({
        summary: '',
        redacted_prompt: '',
        raw_response: '',
        provider: 'Local deterministic fallback',
        model: 'local/ignore',
        used_external: false,
        record_version_id: record.current.id,
        record_content_hash: record.current.content_hash,
      });
    }

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const taxonomy = await loadTaxonomy();
    const aiPrompts = await loadAiPrompts();
    const ownerGuidance = isQuickCaptureRecord(record)
      ? aiPrompts.quick_capture_prompt
      : aiPrompts.email_prompt;
    const mail = getMailFields(record);
    const matchedProfile = matchRecipientProfile(taxonomy?.recipient_profiles, {
      deliveredTo: mail.deliveredTo,
      to: mail.to,
      cc: mail.cc,
    });

    const codebook = new LiveCodebook({ customTerms, recipientProfile: matchedProfile });
    try {
      const redactedTitle = codebook.encode(mail.title);
      const redactedSender = codebook.encode(mail.sender);
      const redactedBody = codebook.encode(mail.body);

      const provider = deps.settingsConfig
        ? await deps.settingsConfig.resolveActiveProviderCredentials('paraphraser')
        : null;

      const redactedUserPrompt = buildUntrustedEmailPrompt({
        redactedTitle,
        redactedSender,
        redactedBody,
        ownerGuidance,
        recipientContextLine: codebook.getRecipientContextLine(),
        extraLines: [`Retention mode: ${retention}`],
      });

      const fallbackSummary = redactedBody
        ? `${redactedTitle} — ${redactedBody.slice(0, 220)}`
        : `${redactedTitle} (from ${redactedSender})`;

      const aiRes = await callOpenAiCompatibleChat({
        provider,
        systemPrompt: composeResummarizeSystemPrompt(aiPrompts.system_prompt),
        redactedUserPrompt,
        fallbackText: fallbackSummary,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      });

      const decodedSummary = codebook.decodeOwnerText(aiRes.text);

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
        summary: decodedSummary.text,
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        decode_mismatch: decodedSummary.hasUnknownTokens,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
        record_version_id: updatedVersion.id,
        record_content_hash: updatedVersion.content_hash,
      });
    } finally {
      codebook.wipe();
    }
  });

  api.post('/ai/redraft', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const recordId = requireStringField(body, 'record_id', 120);
    const currentReply = typeof body.current_reply === 'string' ? body.current_reply.slice(0, 2000) : '';
    const rawTone = typeof body.tone === 'string' && body.tone.trim() ? body.tone.trim().slice(0, 60) : 'concise and polite';
    const rawIntent = typeof body.intent === 'string' ? body.intent.trim().toLowerCase() : undefined;
    const intent = rawIntent && ALLOWED_INTENTS.has(rawIntent) ? rawIntent : undefined;
    const instruction = typeof body.instruction === 'string' && body.instruction.trim()
      ? body.instruction.trim().slice(0, 1000)
      : undefined;

    const record = await deps.records.getRecord(recordId);

    if (isHardBlockedVaultOrHeldRecord(record)) {
      throw new PhiLocalOnlyError();
    }
    if (isPatientClassifiedRecord(record)) {
      return handlePatientAiRequest(c, record, 'redraft', {
        ...(intent ? { intent } : {}),
        ...(instruction ? { instruction } : {}),
        tone: rawTone,
      });
    }

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const taxonomy = await loadTaxonomy();
    const aiPrompts = await loadAiPrompts();
    const ownerGuidance = isQuickCaptureRecord(record)
      ? aiPrompts.quick_capture_prompt
      : aiPrompts.email_prompt;
    const mail = getMailFields(record);
    const matchedProfile = matchRecipientProfile(taxonomy?.recipient_profiles, {
      deliveredTo: mail.deliveredTo,
      to: mail.to,
      cc: mail.cc,
    });

    const codebook = new LiveCodebook({ customTerms, recipientProfile: matchedProfile });
    try {
      const redactedTitle = codebook.encode(mail.title);
      const redactedSender = codebook.encode(mail.sender);
      const redactedBody = codebook.encode(mail.body);
      const redactedDraft = codebook.encode(currentReply);
      const redactedTone = codebook.encode(rawTone);
      const redactedInstruction = instruction ? codebook.encode(instruction) : '';

      const provider = deps.settingsConfig
        ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
        : null;

      const redactedUserPrompt = buildUntrustedEmailPrompt({
        redactedTitle,
        redactedSender,
        redactedBody,
        ownerGuidance,
        recipientContextLine: codebook.getRecipientContextLine(),
        extraLines: [
          `Tone: ${redactedTone}`,
          ...(intent ? [`Intent: ${intent}`] : []),
          ...(redactedInstruction ? [`Instruction: ${redactedInstruction}`] : []),
          ...(redactedDraft ? [`Current draft: ${redactedDraft}`] : []),
        ],
      });

      const det = buildDeterministicRedraft(redactedTitle, intent, instruction);

      const aiRes = await callOpenAiCompatibleChat({
        provider,
        systemPrompt: composeRedraftSystemPrompt(aiPrompts.system_prompt),
        redactedUserPrompt,
        fallbackText: JSON.stringify(det),
        responseFormatJson: true,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      });

      let rawReplyText = det.reply_text;
      let rawSubjectHint = det.subject_hint;

      if (aiRes.used_external) {
        try {
          const parsedJson: unknown = JSON.parse(stripThinkAndFences(aiRes.text));
          const validated = RedraftOutputSchema.safeParse(parsedJson);
          if (validated.success) {
            rawReplyText = validated.data.reply_text;
            if (validated.data.subject_hint) rawSubjectHint = validated.data.subject_hint;
          } else {
            rawReplyText = aiRes.text;
          }
        } catch {
          rawReplyText = aiRes.text;
        }
      }

      const decodedReply = codebook.decodeOwnerText(rawReplyText);
      const decodedSubject = codebook.decodeOwnerText(rawSubjectHint);
      const decodeMismatch = decodedReply.hasUnknownTokens || decodedSubject.hasUnknownTokens;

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
        reply_text: decodedReply.text,
        subject_hint: decodedSubject.text,
        redacted_prompt: aiRes.redacted_prompt,
        raw_response: aiRes.raw_response,
        decode_mismatch: decodeMismatch,
        provider: aiRes.provider,
        model: aiRes.model,
        used_external: aiRes.used_external,
        record_version_id: updatedVersion.id,
        record_content_hash: updatedVersion.content_hash,
      });
    } finally {
      codebook.wipe();
    }
  });

  // --- R3-11: Unscored Inbox Counter + Async / Sync Proposal Runner ---

  api.get('/proposals/unscored-count', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const activeRun = batchRunsByTenant.get(tenantId);
    let unscoredInbox = 0;

    const slimCapable = deps.records as {
      queryRecordsSlim?: (q: {
        kinds?: string[];
        inbox_only?: boolean;
        limit?: number;
        cursor?: string | null;
      }) => Promise<{ items: Array<{ id: string; trashed: boolean; fields: Record<string, unknown> }>; next_cursor: string | null }>;
    };

    const isProtectedFields = (fields: Record<string, unknown>) => {
      const fs = typeof fields.sensitivity === 'string' ? fields.sensitivity.trim().toLowerCase() : '';
      return fs === 'phi' || fs === 'vault'
        || fields.patient_classified === true
        || fields.telemetry_excluded === true
        || fields.held === true
        || (typeof fields.held === 'string' && fields.held.trim().length > 0);
    };

    if (typeof slimCapable.queryRecordsSlim === 'function') {
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const queried = await slimCapable.queryRecordsSlim({
          kinds: ['mail'],
          inbox_only: true,
          limit: 100,
          cursor,
        });
        for (const item of queried.items) {
          if (item.trashed) continue;
          if (isProtectedFields(item.fields)) continue;
          const disp = item.fields.disposition;
          if (disp === 'archive' || disp === 'bin' || disp === 'archived') continue;
          if (isAlreadyScoredExternally(item.fields)) continue;
          unscoredInbox += 1;
        }
        if (!queried.next_cursor || queried.items.length === 0) break;
        cursor = queried.next_cursor;
      }
    } else {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const queried = await deps.records.queryRecords({
          kinds: ['mail'],
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const r of queried.rows) {
          if (r.current.trashed) continue;
          if (isPhiOrProtectedRecord(r)) continue;
          const inboxState = r.current.fields.inbox_state;
          if (inboxState === 'triaged' || inboxState === 'archived' || inboxState === 'done') continue;
          if (
            inboxState === 'snoozed'
            && typeof r.current.fields.snoozed_until === 'string'
            && Date.parse(r.current.fields.snoozed_until) > Date.now()
          ) {
            continue;
          }
          const disp = r.current.fields.disposition;
          if (disp === 'archive' || disp === 'bin' || disp === 'archived') continue;
          if (isAlreadyScoredExternally(r.current.fields)) continue;
          unscoredInbox += 1;
        }
        if (!queried.next_cursor || queried.rows.length === 0) break;
        cursor = queried.next_cursor;
      }
    }

    return c.json({
      unscored_inbox: unscoredInbox,
      running: activeRun?.running ?? false,
      processed: activeRun?.processed ?? 0,
      total: activeRun?.total ?? 0,
    });
  });

  const scoreSingleCandidate = async (params: {
    candidateId: string;
    customTerms: readonly CustomCodebookTerm[];
    taxonomy: TaxonomyConfig | null;
    aiPrompts: AiPromptsConfig;
    primaryProvider: ResolvedAiProviderCredentials | null;
    decisionProvider: ResolvedAiProviderCredentials | null;
    forceSingle: boolean;
    editedPrompt?: string | undefined;
    includeRollingContext?: boolean;
    budgetPausedRef: { paused: boolean };
  }): Promise<
    | { status: 'skipped_phi' }
    | { status: 'skipped_already_scored' }
    | { status: 'skipped_other' }
    | {
        status: 'scored';
        result: {
          record_id: string;
          workspace: string;
          disposition: 'keep' | 'archive' | 'bin' | 'unsubscribe';
          confidence: number;
          used_external: boolean;
          winning_engine: WinningEngine;
          context_layers_used: string[];
        };
      }
  > => {
    const rec = await deps.records!.getRecord(params.candidateId);
    const isQuickCapture = isQuickCaptureRecord(rec);
    if ((rec.kind !== 'mail' && !isQuickCapture) || rec.current.trashed) {
      return { status: 'skipped_other' };
    }
    if (isPhiOrProtectedRecord(rec)) {
      return { status: 'skipped_phi' };
    }
    // R3-11: Always skip mail where ai_suggestion.used_external === true unless single-mail force: true.
    if (!params.forceSingle && isAlreadyScoredExternally(rec.current.fields)) {
      return { status: 'skipped_already_scored' };
    }

    const mail = getMailFields(rec);
    const matchedProfile: MatchedRecipientProfile | null = matchRecipientProfile(
      params.taxonomy?.recipient_profiles,
      { deliveredTo: mail.deliveredTo, to: mail.to, cc: mail.cc },
    );

    const local = classifyRecordLocally(rec);
    const shadowMode = deps.shadowMode === true;

    // Tier 1: Owner Plain-Code Rules FIRST (always take precedence over learned templates),
    // then Self-Improving TypeScript Template Parser (R3-22, <1ms, $0, proposal-only).
    let rulesMatched = false;
    let rulesWorkspace = matchedProfile?.default_workspace ?? local.workspace;
    let rulesDisposition: 'keep' | 'archive' | 'bin' | 'unsubscribe' = local.disposition;
    let templateMatch: TemplateMatchResult | null = null;

    if (deps.rules) {
      try {
        const evalRes = await deps.rules.evaluateMail(
          buildRuleMailInput(rec, { recipientProfile: matchedProfile?.profile.id ?? null }),
        );
        if (evalRes.choice.tags.length > 0 || evalRes.choice.action !== null) {
          rulesMatched = true;
          if (evalRes.choice.tags.length > 0) rulesWorkspace = evalRes.choice.tags[0]!;
          if (evalRes.choice.action === 'archive' || evalRes.choice.action === 'keep') {
            rulesDisposition = evalRes.choice.action;
          } else if (evalRes.choice.action === 'trash') {
            rulesDisposition = 'bin';
          }
        }
      } catch {
        // Ignore rule eval error and continue down tiers
      }
    }

    if (!rulesMatched && deps.templateParser) {
      try {
        const listIdVal = typeof rec.current.fields.list_id === 'string' ? rec.current.fields.list_id : null;
        const listUnsub = Boolean(
          rec.current.fields.list_unsubscribe_url || rec.current.fields.list_unsubscribe_mailto,
        );
        const occurredAtVal = typeof rec.current.fields.occurred_at === 'string'
          ? rec.current.fields.occurred_at
          : null;
        const rawAttachments = Array.isArray(rec.current.fields.attachments)
          ? (rec.current.fields.attachments as Array<{ name?: string; filename?: string; type?: string; mime?: string }>)
              .map((a) => ({
                name: String(a?.name ?? a?.filename ?? ''),
                type: String(a?.type ?? a?.mime ?? ''),
              }))
              .filter((a) => a.name.length > 0 || a.type.length > 0)
          : undefined;
        templateMatch = await deps.templateParser.matchMail({
          sender: mail.sender,
          subject: mail.title,
          body: mail.body,
          fields: rec.current.fields,
          list_id: listIdVal,
          list_unsubscribe: listUnsub,
          ...(rawAttachments && rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
          has_attachment: mail.hasPdf
            || rec.current.fields.has_attachment === true
            || (rawAttachments !== undefined && rawAttachments.length > 0),
          ...(mail.hasPdf ? { attachment_exts: ['pdf'] } : {}),
          occurred_at: occurredAtVal,
        });
        if (templateMatch) {
          rulesMatched = true;
          if (templateMatch.workspaces.length > 0) rulesWorkspace = templateMatch.workspaces[0]!;
          rulesDisposition = templateMatch.disposition;
        }
      } catch {
        // Ignore template match error and fall through to ML/AI
      }
    }

    // Tier 2: Structural-only Local ML
    const features = extractStructuralFeatures({
      sender: mail.sender,
      subject: mail.title,
      hasPdf: mail.hasPdf,
      dept: mail.dept,
      phi: false,
      ...(matchedProfile ? { recipientProfileId: matchedProfile.profile.id } : {}),
    });
    const mlPrediction = classifier.predict(features);
    const mlHighConfidence = mlPrediction !== null && mlPrediction.confidence >= ML_SHORT_CIRCUIT_THRESHOLD;

    // Determine if we short-circuit before Tier 3/4 (never short-circuit on forceSingle or shadowMode).
    let winningEngine: WinningEngine = 'plain_code';
    let shouldCallDecision = false;
    let shouldCallMainAi = false;

    if (params.forceSingle || shadowMode) {
      shouldCallDecision = Boolean(params.decisionProvider);
      shouldCallMainAi = Boolean(params.primaryProvider);
    } else if (rulesMatched) {
      winningEngine = 'plain_code';
    } else if (mlHighConfidence) {
      winningEngine = 'local_ml';
    } else {
      shouldCallDecision = Boolean(params.decisionProvider);
      shouldCallMainAi = Boolean(params.primaryProvider);
    }

    const codebook = new LiveCodebook({
      customTerms: params.customTerms,
      recipientProfile: matchedProfile,
    });
    try {
      const redactedTitle = codebook.encode(mail.title);
      const redactedSender = codebook.encode(mail.sender);
      const redactedBody = codebook.encode(mail.body);

      const recipientLabelNames = new Set(
        (params.taxonomy?.recipient_profiles ?? [])
          .filter((p) => !p.archived)
          .flatMap((p) => [
            p.display_label.trim().toLowerCase(),
            p.display_label.slice(0, 50).trim().toLowerCase(),
          ]),
      );
      const taxonomyHint = params.taxonomy
        ? {
            workspaces: params.taxonomy.workspaces.filter((w) => !w.archived).map((w) => w.name),
            tags: params.taxonomy.tags.filter((t) => !t.archived).map((t) => t.name),
            nb_labels: params.taxonomy.nb_labels
              .filter((l) => !l.archived && !recipientLabelNames.has(l.name.trim().toLowerCase()))
              .map((l) => l.name),
            email_labels: DEFAULT_ALLOWED_EMAIL_LABELS,
          }
        : undefined;

      let historicalContextBlock = '';
      let contextLayersUsed: string[] = [];
      if (params.includeRollingContext !== false && deps.rollingContext) {
        const rolling = await deps.rollingContext.buildForMail({ mailRecord: rec, codebook });
        historicalContextBlock = rolling.contextBlock;
        contextLayersUsed = [...rolling.layersUsed];
      }

      // Compact 30-day active Open Stories hint (non-PHI, Presidio/name-scrubbed + Codebook-encoded + leak-checked)
      let openStoriesBlock = '';
      const offeredStoryIds = new Set<string>();
      const offeredStoryTitles = new Map<string, string>();
      if (deps.stories) {
        try {
          const hints = await deps.stories.listOpenStoryHints(15);
          const safeLines: string[] = [];
          const tracked = codebook.getTrackedLeakSeed();
          let storyIdx = 0;
          for (const h of hints) {
            storyIdx += 1;
            const detectedNames: string[] = [];
            let workingTitle = h.title;
            let presidioUsed = false;

            if (deps.deidentifier) {
              try {
                const deid = await deps.deidentifier.deidentify(workingTitle);
                workingTitle = deid.text;
                if (Array.isArray(deid.detectedNames)) {
                  detectedNames.push(...deid.detectedNames);
                }
                presidioUsed = true;
              } catch {
                // Fail-closed to safe fallback label below
                workingTitle = `[STORY-${storyIdx}]`;
              }
            }

            // Conservative personal-name guard (even when Presidio is unavailable or misses a name):
            // replace raw free-text title with `[STORY-N]` if any likely personal name remains.
            if (!presidioUsed || containsLikelyPersonalName(workingTitle)) {
              if (containsLikelyPersonalName(workingTitle)) {
                workingTitle = `[STORY-${storyIdx}]`;
              }
            }

            const titleSafe = codebook.encode(workingTitle);
            const refSafe = h.reference_no ? codebook.encode(h.reference_no) : '';
            const hintLeak = checkLeak(
              { title: titleSafe, ref: refSafe },
              {
                names: [...tracked.names, ...detectedNames],
                addresses: tracked.addresses,
                strict: false,
              },
            );
            if (!hintLeak.ok) continue;
            // Also block clinical/doctor markers in story hints
            if (/\b(?:abha|uhid|mrn|patient[\s._-]*id|dr\.?\s+\p{L}|mbbs)\b/iu.test(`${titleSafe} ${refSafe}`)) {
              continue;
            }
            offeredStoryIds.add(h.id);
            offeredStoryTitles.set(h.id, h.title);
            const refPart = refSafe ? ` [ref: ${refSafe}]` : '';
            safeLines.push(`- ${h.id}: ${titleSafe}${refPart}`);
          }
          if (safeLines.length > 0) {
            openStoriesBlock = `<OPEN_STORIES_HINT>\n${safeLines.join('\n')}\n</OPEN_STORIES_HINT>`;
          }
        } catch {
          // Ignore story hint lookup failure and continue triage
        }
      }

      const ownerGuidance = isQuickCapture
        ? params.aiPrompts.quick_capture_prompt
        : params.aiPrompts.email_prompt;
      const triageSystemPrompt = composeTriageSystemPrompt(params.aiPrompts.system_prompt);

      const defaultPrompt = buildUntrustedEmailPrompt({
        redactedTitle,
        redactedSender,
        redactedBody,
        ownerGuidance,
        recipientContextLine: codebook.getRecipientContextLine(),
        ...(openStoriesBlock ? { openStoriesBlock } : {}),
        ...(historicalContextBlock ? { historicalContextBlock } : {}),
        ...(taxonomyHint ? { taxonomyHint } : {}),
      });

      let finalRedactedPrompt: string;
      if (params.editedPrompt !== undefined) {
        const candidatePrompt = params.includeRollingContext !== false
          ? params.editedPrompt
          : stripHistoricalContextBlock(params.editedPrompt);
        finalRedactedPrompt = verifyEditedPromptOrThrow(codebook, candidatePrompt, mail.sender);
        contextLayersUsed = params.includeRollingContext !== false
          ? detectContextLayersInPrompt(finalRedactedPrompt)
          : [];
      } else {
        finalRedactedPrompt = defaultPrompt;
      }

      const checkBudget = async (prov: ResolvedAiProviderCredentials, engine: 'decision_model' | 'generative'): Promise<boolean> => {
        if (!deps.budgets) return true;
        if (params.budgetPausedRef.paused) return false;
        const costUsd = isLocalProviderUrl(prov.base_url) ? 0 : CLOUD_CALL_ESTIMATE_USD;
        const res = await deps.budgets.trySpend({
          budget: 'ordinary',
          costUsd,
          mailId: rec.id,
          model: prov.model,
          engine,
          queueOnPause: false,
        });
        if (!res.allowed) {
          params.budgetPausedRef.paused = true;
          return false;
        }
        return true;
      };

      // Tier 3: Optional Decision Model (ZDR enforced for OpenRouter endpoints)
      let decisionParsed: StructuredProposalOutput | null = null;
      let decisionAiRes: Awaited<ReturnType<typeof callOpenAiCompatibleChat>> | null = null;
      if (shouldCallDecision && params.decisionProvider) {
        const allowed = await checkBudget(params.decisionProvider, 'decision_model');
        if (allowed) {
          decisionAiRes = await callOpenAiCompatibleChat({
            provider: params.decisionProvider,
            systemPrompt: triageSystemPrompt,
            redactedUserPrompt: finalRedactedPrompt,
            fallbackText: `${local.rationale} Suggested workspace: ${local.workspace} (${local.disposition}).`,
            responseFormatJson: true,
            zeroDataRetention: true,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
          });
          if (decisionAiRes.used_external) {
            try {
              const p = StructuredProposalOutputSchema.safeParse(
                JSON.parse(stripThinkAndFences(decisionAiRes.text)),
              );
              if (p.success) {
                decisionParsed = params.taxonomy
                  ? clampProposalToTaxonomy(p.data, params.taxonomy, DEFAULT_ALLOWED_EMAIL_LABELS)
                  : p.data;
              }
            } catch {
              // Ignore unparseable decision model response and fall through to Main AI
            }
          }
          if (
            decisionParsed
            && decisionParsed.confidence >= DM_SHORT_CIRCUIT_THRESHOLD
            && !params.forceSingle
            && !shadowMode
          ) {
            winningEngine = 'decision_model';
            shouldCallMainAi = false;
          }
        }
      }

      // Tier 4: Main Generative LLM
      let mainParsed: StructuredProposalOutput | null = null;
      let mainAiRes: Awaited<ReturnType<typeof callOpenAiCompatibleChat>> | null = null;
      if (shouldCallMainAi && params.primaryProvider) {
        const allowed = await checkBudget(params.primaryProvider, 'generative');
        if (allowed) {
          mainAiRes = await callOpenAiCompatibleChat({
            provider: params.primaryProvider,
            systemPrompt: triageSystemPrompt,
            redactedUserPrompt: finalRedactedPrompt,
            fallbackText: `${local.rationale} Suggested workspace: ${local.workspace} (${local.disposition}).`,
            responseFormatJson: true,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
          });
          if (mainAiRes.used_external) {
            winningEngine = 'generative_llm';
            try {
              const p = StructuredProposalOutputSchema.safeParse(
                JSON.parse(stripThinkAndFences(mainAiRes.text)),
              );
              if (p.success) {
                mainParsed = params.taxonomy
                  ? clampProposalToTaxonomy(p.data, params.taxonomy, DEFAULT_ALLOWED_EMAIL_LABELS)
                  : p.data;
              }
            } catch {
              // Plain text response handled gracefully below
            }
          }
        }
      }

      if (winningEngine !== 'generative_llm' && decisionAiRes?.used_external) {
        winningEngine = 'decision_model';
      }

      const activeStructured = winningEngine === 'decision_model' ? decisionParsed : (mainParsed ?? decisionParsed);
      const activeAiRes = winningEngine === 'decision_model' ? decisionAiRes : (mainAiRes ?? decisionAiRes);

      // Build Channel A decoded fields
      let decodeMismatch = false;
      const decodeField = (val: string | null | undefined): string => {
        if (!val) return '';
        const dec = codebook.decodeOwnerText(val);
        if (dec.hasUnknownTokens) decodeMismatch = true;
        return dec.text;
      };

      // Split ws_<slug> and tag_<slug> ML labels back into clean canonical display names (Rule 4).
      const slugifyMl = (s: string) =>
        s.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
      const wsCanonicalBySlug = new Map<string, string>();
      const tagCanonicalBySlug = new Map<string, string>();
      if (params.taxonomy) {
        for (const w of params.taxonomy.workspaces) {
          if (w.archived) continue;
          const slug = slugifyMl(w.name);
          if (slug) {
            wsCanonicalBySlug.set(slug, w.name);
            wsCanonicalBySlug.set(slug.slice(0, 29), w.name);
          }
        }
        for (const t of params.taxonomy.tags) {
          if (t.archived) continue;
          const slug = slugifyMl(t.name);
          if (slug) {
            tagCanonicalBySlug.set(slug, t.name);
            tagCanonicalBySlug.set(slug.slice(0, 28), t.name);
          }
        }
      }
      const humanizeSlug = (slug: string) =>
        slug
          .split(/[_-]+/)
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(' ');

      const mlWorkspaces: string[] = [];
      const mlTags: string[] = [];
      for (const rawLbl of mlPrediction?.choice.tags ?? []) {
        if (rawLbl.startsWith('ws_')) {
          const slug = rawLbl.slice(3);
          const resolved = wsCanonicalBySlug.get(slug) ?? humanizeSlug(slug);
          if (resolved && !mlWorkspaces.includes(resolved)) mlWorkspaces.push(resolved);
        } else if (rawLbl.startsWith('tag_')) {
          const slug = rawLbl.slice(4);
          const resolved = tagCanonicalBySlug.get(slug) ?? humanizeSlug(slug);
          if (resolved && !mlTags.includes(resolved)) mlTags.push(resolved);
        } else {
          const resolved = wsCanonicalBySlug.get(rawLbl) ?? humanizeSlug(rawLbl);
          if (resolved && !mlWorkspaces.includes(resolved)) mlWorkspaces.push(resolved);
        }
      }

      const finalWorkspace =
        activeStructured?.workspaces[0]
        ?? (winningEngine === 'local_ml' && mlWorkspaces[0] ? mlWorkspaces[0] : undefined)
        ?? (rulesMatched ? rulesWorkspace : undefined)
        ?? matchedProfile?.default_workspace
        ?? local.workspace;

      const finalDisposition: 'keep' | 'archive' | 'bin' | 'unsubscribe' =
        activeStructured?.disposition
        ?? (winningEngine === 'local_ml' && mlPrediction?.choice.action
          ? (mlPrediction.choice.action === 'trash' ? 'bin' : mlPrediction.choice.action === 'reply' ? 'keep' : mlPrediction.choice.action)
          : undefined)
        ?? (rulesMatched ? rulesDisposition : local.disposition);

      const finalConfidence =
        activeStructured?.confidence
        ?? (winningEngine === 'plain_code' && templateMatch ? templateMatch.confidence : undefined)
        ?? (winningEngine === 'local_ml' && mlPrediction ? Number(mlPrediction.confidence.toFixed(2)) : undefined)
        ?? (activeAiRes?.used_external ? Math.min(0.95, Number((local.confidence + 0.04).toFixed(2))) : local.confidence);

      const templatePlanSentence = templateMatch
        ? `Matched learned template (${finalDisposition} -> ${finalWorkspace}${templateMatch.filing_folder ? `, file to ${templateMatch.filing_folder}` : ''}).`
        : null;

      const planSentence = activeStructured
        ? decodeField(activeStructured.plan_sentence)
        : decodeField(activeAiRes?.text || templatePlanSentence || `${local.rationale} Suggested workspace: ${finalWorkspace} (${finalDisposition}).`);
      const summary = activeStructured ? decodeField(activeStructured.summary) : '';
      const replyDraft = activeStructured?.reply_draft ? decodeField(activeStructured.reply_draft) : null;

      const nbLabels = [...(activeStructured?.nb_labels ?? [])];
      if (matchedProfile && !nbLabels.some((l) => l.toLowerCase() === matchedProfile.nb_label.toLowerCase())) {
        nbLabels.push(matchedProfile.nb_label);
      }

      const mlConfidence = mlPrediction
        ? Number(mlPrediction.confidence.toFixed(2))
        : Number(Math.max(0.55, local.confidence - 0.03).toFixed(2));
      const ruleConfidence = templateMatch ? templateMatch.confidence : (rulesMatched ? 0.95 : local.confidence);

      const decisionSuggestionJson = (decisionAiRes || decisionParsed)
        ? JSON.stringify({
            workspaces: decisionParsed?.workspaces.length ? decisionParsed.workspaces : [finalWorkspace],
            tags: decisionParsed?.tags ?? local.tags,
            nb_labels: decisionParsed?.nb_labels ?? [],
            disposition: decisionParsed?.disposition ?? finalDisposition,
            plan_sentence: decisionParsed
              ? decodeField(decisionParsed.plan_sentence)
              : decodeField(decisionAiRes?.text || ''),
            rationale: decisionParsed
              ? decodeField(decisionParsed.plan_sentence)
              : decodeField(decisionAiRes?.text || ''),
            confidence: decisionParsed?.confidence ?? finalConfidence,
            redactedPrompt: decisionAiRes?.redacted_prompt ?? finalRedactedPrompt,
            rawResponse: decisionAiRes?.raw_response ?? JSON.stringify({ mode: 'decision_model' }),
            provider: decisionAiRes?.provider ?? params.decisionProvider?.nickname ?? 'Decision Model',
            model: decisionAiRes?.model ?? params.decisionProvider?.model ?? 'decision/unknown',
            used_external: decisionAiRes?.used_external ?? false,
          })
        : undefined;

      const rawStoryLink = activeStructured?.story_link_suggestion;
      const validatedStoryLinkSuggestion =
        rawStoryLink
        && rawStoryLink.suggested === true
        && typeof rawStoryLink.story_id === 'string'
        && offeredStoryIds.has(rawStoryLink.story_id)
          ? {
              suggested: true,
              story_id: rawStoryLink.story_id,
              story_title:
                (rawStoryLink.story_title ? decodeField(rawStoryLink.story_title) : '')
                || offeredStoryTitles.get(rawStoryLink.story_id)
                || null,
              reason: rawStoryLink.reason ? decodeField(rawStoryLink.reason) : null,
            }
          : undefined;

      await deps.records!.editRecord(
        rec.id,
        rec.current.id,
        rec.current.content_hash,
        {
          set: {
            ai_suggestion: JSON.stringify({
              workspaces: activeStructured?.workspaces.length
                ? activeStructured.workspaces
                : (templateMatch && templateMatch.workspaces.length > 0 ? templateMatch.workspaces : [finalWorkspace]),
              tags: activeStructured?.tags ?? (templateMatch ? templateMatch.tags : (winningEngine === 'local_ml' && mlTags.length ? mlTags : local.tags)),
              nb_labels: nbLabels,
              email_labels: activeStructured?.email_labels ?? [],
              proposed_new_taxonomy: activeStructured?.proposed_new_taxonomy ?? { tags: [], nb_labels: [] },
              disposition: finalDisposition,
              retention: activeStructured?.retention ?? 'summary',
              priority: activeStructured?.priority ?? 'medium',
              unsubscribe_recommended: activeStructured?.unsubscribe_recommended ?? false,
              needs_reply: activeStructured?.needs_reply ?? false,
              reply_send_mode: activeStructured?.reply_send_mode ?? 'leave_it',
              reply_draft: replyDraft,
              ...(activeStructured?.snooze_suggestion ? { snooze_suggestion: activeStructured.snooze_suggestion } : {}),
              ...(activeStructured?.calendar_suggestion ? { calendar_suggestion: activeStructured.calendar_suggestion } : {}),
              ...(validatedStoryLinkSuggestion
                ? { story_link_suggestion: validatedStoryLinkSuggestion }
                : {}),
              ...(templateMatch
                ? {
                    template_id: templateMatch.template_id,
                    filing_folder: templateMatch.filing_folder,
                    extracted_amount: templateMatch.amount,
                    extracted_reference_no: templateMatch.reference_no,
                  }
                : {}),
              plan_sentence: planSentence,
              summary,
              rationale: planSentence,
              confidence: finalConfidence,
              winning_engine: winningEngine,
              decode_mismatch: decodeMismatch,
              context_layers_used: contextLayersUsed,
              redactedPrompt: activeAiRes?.redacted_prompt ?? finalRedactedPrompt,
              rawResponse: activeAiRes?.raw_response ?? JSON.stringify({ mode: winningEngine }),
              provider: activeAiRes?.provider ?? (templateMatch ? 'Learned TS Template Parser' : 'Local deterministic fallback'),
              model: activeAiRes?.model ?? (templateMatch ? 'local/template_parser' : 'local/deterministic'),
              used_external: activeAiRes?.used_external ?? false,
            }),
            ...(decisionSuggestionJson !== undefined ? { decision_suggestion: decisionSuggestionJson } : {}),
            ml_suggestion: JSON.stringify({
              workspaces: mlWorkspaces.length ? mlWorkspaces : [local.workspace],
              tags: mlTags.length ? mlTags : local.tags,
              disposition: mlPrediction?.choice.action === 'trash'
                ? 'bin'
                : (mlPrediction?.choice.action === 'archive' || mlPrediction?.choice.action === 'keep'
                  ? mlPrediction.choice.action
                  : local.disposition),
              rationale: `Local ML (<5ms): ${local.rationale}`,
              confidence: mlConfidence,
            }),
            rule_suggestion: JSON.stringify({
              workspaces: templateMatch && templateMatch.workspaces.length > 0 ? templateMatch.workspaces : [rulesWorkspace],
              tags: templateMatch ? templateMatch.tags : local.tags,
              disposition: rulesDisposition,
              ...(templateMatch
                ? {
                    template_id: templateMatch.template_id,
                    filing_folder: templateMatch.filing_folder,
                    amount: templateMatch.amount,
                    reference_no: templateMatch.reference_no,
                  }
                : {}),
              rationale: templateMatch
                ? `Learned TS Template Parser (<1ms, $0): template ${templateMatch.template_id}`
                : `Plain Code rules: ${local.rationale}`,
              confidence: ruleConfidence,
            }),
          },
        },
        `run-now-proposals-${rec.id}-${randomUUID()}`,
      );

      return {
        status: 'scored',
        result: {
          record_id: rec.id,
          workspace: finalWorkspace,
          disposition: finalDisposition,
          confidence: finalConfidence,
          used_external: activeAiRes?.used_external ?? false,
          winning_engine: winningEngine,
          context_layers_used: contextLayersUsed,
        },
      };
    } finally {
      codebook.wipe();
    }
  };

  api.post('/proposals/run-now', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Records store not configured' }, 501);
    }
    const body = await readJsonBody(c);
    const rawLimit = typeof body.limit === 'number' && Number.isFinite(body.limit)
      ? Math.trunc(body.limit)
      : 10;
    const limit = Math.max(1, Math.min(25, rawLimit));
    const force = body.force === true;
    const isAsync = body.async === true;
    const editedPrompt = parseOptionalEditedPrompt(body);
    const includeRollingContext = body.include_rolling_context !== false;

    const customTerms = codebookStore ? await codebookStore.list() : [];
    const taxonomy = await loadTaxonomy();
    const aiPrompts = await loadAiPrompts();
    const primaryProvider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('primary')
      : null;
    const decisionProvider = deps.settingsConfig
      ? await deps.settingsConfig.resolveActiveProviderCredentials('decision')
      : null;
    const localOnlyMode = primaryProvider === null && decisionProvider === null;
    const shouldSkipScored = (fields: Record<string, unknown>): boolean => {
      if (force) return false;
      if (localOnlyMode) {
        return Boolean(fields.ai_suggestion && fields.ml_suggestion && fields.rule_suggestion);
      }
      return isAlreadyScoredExternally(fields);
    };

    const candidateIds: string[] = [];
    const seenIds = new Set<string>();
    let skippedPhi = 0;
    const pushCandidateId = (rawId: string) => {
      const trimmed = rawId.trim();
      if (!trimmed || seenIds.has(trimmed)) return;
      seenIds.add(trimmed);
      candidateIds.push(trimmed);
    };

    const explicitIds = Array.isArray(body.record_ids) && body.record_ids.length > 0;
    if (explicitIds) {
      for (const x of body.record_ids as unknown[]) {
        if (candidateIds.length >= limit) break;
        if (typeof x === 'string') pushCandidateId(x);
      }
    } else {
      const slimCapable = deps.records as {
        queryRecordsSlim?: (q: {
          kinds?: string[];
          inbox_only?: boolean;
          limit?: number;
          cursor?: string | null;
        }) => Promise<{ items: Array<{ id: string; trashed: boolean; fields: Record<string, unknown> }>; next_cursor: string | null }>;
      };
      const isProtectedFields = (fields: Record<string, unknown>, sensitivity?: string) => {
        const s = typeof sensitivity === 'string' ? sensitivity.trim().toLowerCase() : '';
        const fs = typeof fields.sensitivity === 'string' ? fields.sensitivity.trim().toLowerCase() : '';
        return s === 'phi' || s === 'vault' || fs === 'phi' || fs === 'vault'
          || fields.patient_classified === true
          || fields.telemetry_excluded === true
          || fields.held === true
          || (typeof fields.held === 'string' && fields.held.trim().length > 0);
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
            if (shouldSkipScored(item.fields)) {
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
            const inboxState = r.current.fields.inbox_state;
            if (inboxState === 'triaged' || inboxState === 'archived' || inboxState === 'done') continue;
            if (
              inboxState === 'snoozed'
              && typeof r.current.fields.snoozed_until === 'string'
              && Date.parse(r.current.fields.snoozed_until) > Date.now()
            ) {
              continue;
            }
            const disp = r.current.fields.disposition;
            if (disp === 'archive' || disp === 'bin' || disp === 'archived') continue;
            if (shouldSkipScored(r.current.fields)) {
              continue;
            }
            pushCandidateId(r.id);
          }
          if (!queried.next_cursor || queried.rows.length === 0) break;
          cursor = queried.next_cursor;
        }
      }
    }

    const forceSingle = force && explicitIds && candidateIds.length === 1;
    if (editedPrompt !== undefined && !forceSingle) {
      throw new ApiError(
        422,
        'invalid_params',
        'edited_prompt is only supported for single-record force: true proposal runs',
      );
    }

    if (isAsync) {
      const existingRun = batchRunsByTenant.get(tenantId);
      if (existingRun?.running) {
        return c.json(
          {
            code: 'batch_already_running',
            message: 'A proposal batch is already running for this workspace.',
          },
          409,
        );
      }

      const jobId = randomUUID();
      const state: BatchRunState = {
        jobId,
        running: true,
        processed: 0,
        total: candidateIds.length,
      };
      batchRunsByTenant.set(tenantId, state);

      void (async () => {
        const budgetPausedRef = { paused: false };
        try {
          for (const candidateId of candidateIds) {
            try {
              const out = await scoreSingleCandidate({
                candidateId,
                customTerms,
                taxonomy,
                aiPrompts,
                primaryProvider,
                decisionProvider,
                forceSingle: false,
                includeRollingContext,
                budgetPausedRef,
              });
              if (out.status === 'scored') {
                state.processed += 1;
                deps.onRecordChanged?.(candidateId);
                deps.onProposalsProgress?.();
              }
            } catch {
              // Isolate per-record errors in async batch
            }
          }
        } finally {
          state.running = false;
          deps.onProposalsProgress?.();
        }
      })();

      return c.json(
        {
          job_id: jobId,
          queued: candidateIds.length,
          status: 'running',
        },
        202,
      );
    }

    // Synchronous mode (backward-compatible default)
    let processed = 0;
    const failedIds: string[] = [];
    const results: Array<{
      record_id: string;
      workspace: string;
      disposition: 'keep' | 'archive' | 'bin' | 'unsubscribe';
      confidence: number;
      used_external: boolean;
      winning_engine: WinningEngine;
      context_layers_used: string[];
    }> = [];
    const budgetPausedRef = { paused: false };

    for (const candidateId of candidateIds) {
      try {
        const out = await scoreSingleCandidate({
          candidateId,
          customTerms,
          taxonomy,
          aiPrompts,
          primaryProvider,
          decisionProvider,
          forceSingle,
          includeRollingContext,
          ...(editedPrompt !== undefined ? { editedPrompt } : {}),
          budgetPausedRef,
        });
        if (out.status === 'skipped_phi') {
          skippedPhi += 1;
        } else if (out.status === 'scored') {
          processed += 1;
          results.push(out.result);
        }
      } catch (err) {
        // Propagate strict 422 leak_blocked directly to caller on single-record edited_prompt
        if (err instanceof LeakBlockedError) {
          return c.json({ code: err.code, message: err.message }, 422);
        }
        failedIds.push(candidateId);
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
