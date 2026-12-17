// C9, compares candidate OpenRouter models on coded vs real-name synthetic mails.
import { encode } from '../../src/ai/encode/encoder.js';
import type { PresidioClient } from '../../src/ai/encode/presidio.js';
import { checkLeak } from '../../src/ai/leak/leak.js';
import { ALLOWED_ACTIONS, buildPromptMessages, type ChatMessage } from '../../src/ai/ask/prompt.js';
import { validateModelAnswer } from '../../src/ai/ask/schema.js';
import { FakeOpenRouterTransport, type OpenRouterTransport } from '../../src/ai/ask/openrouter.js';
import { decodeText } from '../../src/ai/decode/decoder.js';
import {
  BENCHMARK_GENERAL_RULES, BENCHMARK_TAGS, DEFAULT_CANDIDATE_MODELS,
  SYNTHETIC_BENCHMARK_MAILS, type BenchmarkMail,
} from './fixtures.js';

export type Variant = 'coded' | 'real_name';

export interface VariantScore {
  model: string;
  variant: Variant;
  total: number;
  validJson: number;
  tagMatches: number;
  actionMatches: number;
  decodeSuccess: number;
  leakBlocked: number;
  cachedTokens: number;
}

export interface ModelTestReport {
  mode: 'dry-run' | 'live';
  runAt: string;
  mailCount: number;
  scores: VariantScore[];
  markdown: string;
}

const emptyPresidio: PresidioClient = {
  analyze: async () => [],
};

function buildRealNameOpening(): string {
  const tags = [...BENCHMARK_TAGS].sort();
  const rules = [...BENCHMARK_GENERAL_RULES];
  return [
    'You are NamBox, an assistant that classifies mail.',
    'Answer with a single JSON object matching this exact schema:',
    '{"tags": string[], "action": "keep" | "archive" | "reply" | "trash" | null, "summary": string}',
    'Use the real names given in the mail payload. Do not invent names not present in the mail.',
    `Known workspace tags: ${JSON.stringify(tags)}`,
    `Allowed actions: ${JSON.stringify(ALLOWED_ACTIONS)}`,
    'If a mail needs a tag not in the known list, include it in "tags"; NamBox will show it as a new suggestion.',
    ...(rules.length > 0 ? ['General rules:', ...rules.map((r, i) => `${i + 1}. ${r}`)] : []),
  ].join('\n');
}

function buildRealNameMessages(mail: BenchmarkMail): readonly [ChatMessage, ChatMessage] {
  const opening = buildRealNameOpening();
  const payload = JSON.stringify({
    parties: mail.parties.map((p) => ({ name: p.names[0], kind: p.kind, role: p.role })),
    fields: { subject: mail.subject, firstLines: mail.firstLines },
  });
  return [
    { role: 'system', content: opening },
    { role: 'user', content: payload },
  ];
}

function createDryRunTransport(mail: BenchmarkMail, variant: Variant): FakeOpenRouterTransport {
  return new FakeOpenRouterTransport((req) => {
    let summary = `Synthetic summary for ${mail.subject}.`;
    if (variant === 'coded') {
      const parsed = JSON.parse(req.messages[1]!.content) as { parties: { code: string }[] };
      const firstCode = parsed.parties[0]?.code;
      if (firstCode) summary = `Synthetic summary involving ${firstCode}.`;
    }
    return {
      content: JSON.stringify({
        tags: [...mail.expectedTags],
        action: mail.expectedAction,
        summary,
      }),
      usage: { promptTokens: 240, completionTokens: 45, cachedTokens: 160 },
    };
  });
}

function sameTagSet(actual: readonly string[], expected: readonly string[]): boolean {
  const a = [...actual].map((t) => t.toLowerCase()).sort();
  const b = [...expected].map((t) => t.toLowerCase()).sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export async function runModelTest(opts: {
  dryRun: boolean;
  models?: readonly string[];
  mails?: readonly BenchmarkMail[];
  transport?: OpenRouterTransport;
  now?: Date;
}): Promise<ModelTestReport> {
  const now = opts.now ?? (opts.dryRun ? new Date('2027-02-01T09:00:00Z') : new Date());
  const models = opts.models ?? DEFAULT_CANDIDATE_MODELS;
  const mails = opts.mails ?? SYNTHETIC_BENCHMARK_MAILS;
  const scores: VariantScore[] = [];

  for (const model of models) {
    for (const variant of ['coded', 'real_name'] as const) {
      const score: VariantScore = {
        model,
        variant,
        total: mails.length,
        validJson: 0,
        tagMatches: 0,
        actionMatches: 0,
        decodeSuccess: 0,
        leakBlocked: 0,
        cachedTokens: 0,
      };

      for (const mail of mails) {
        const transport = opts.dryRun ? createDryRunTransport(mail, variant) : opts.transport;
        if (!transport) throw new Error('Live mode requires an OpenRouterTransport');

        let messages: readonly [ChatMessage, ChatMessage];
        let codebook: ReadonlyMap<string, string> = new Map();

        if (variant === 'coded') {
          const encoded = await encode(
            { parties: mail.parties, fields: { subject: mail.subject, firstLines: mail.firstLines } },
            emptyPresidio,
            { now },
          );
          codebook = encoded.codebook;
          messages = buildPromptMessages(
            { workspaceTags: BENCHMARK_TAGS, generalRules: BENCHMARK_GENERAL_RULES },
            encoded.request,
          );
          const leak = checkLeak(messages, {
            names: [...codebook.values(), ...mail.parties.flatMap((p) => p.names)],
            addresses: mail.parties.flatMap((p) => p.addresses ?? []),
            strict: false,
          });
          if (!leak.ok) {
            score.leakBlocked += 1;
            continue;
          }
        } else {
          messages = buildRealNameMessages(mail);
        }

        const res = await transport.send({ model, messages, zeroDataRetention: true });
        score.cachedTokens += res.usage?.cachedTokens ?? 0;

        const validated = validateModelAnswer(res.content, BENCHMARK_TAGS);
        if (!validated.ok) continue;
        score.validJson += 1;

        const actualTags = [...validated.answer.knownTags, ...validated.answer.newSuggestions];
        if (sameTagSet(actualTags, mail.expectedTags)) score.tagMatches += 1;
        if (validated.answer.action === mail.expectedAction) score.actionMatches += 1;

        if (variant === 'coded') {
          const summaryDecoded = decodeText(validated.answer.summary, codebook);
          const suggestionsDecoded = validated.answer.newSuggestions.every((s) => decodeText(s, codebook).ok);
          if (summaryDecoded.ok && suggestionsDecoded) score.decodeSuccess += 1;
        } else {
          score.decodeSuccess += 1;
        }
      }
      scores.push(score);
    }
  }

  const runAt = now.toISOString();
  return {
    mode: opts.dryRun ? 'dry-run' : 'live',
    runAt,
    mailCount: mails.length,
    scores,
    markdown: renderMarkdown(opts.dryRun ? 'dry-run' : 'live', runAt, mails.length, scores),
  };
}

function renderMarkdown(mode: 'dry-run' | 'live', runAt: string, mailCount: number, scores: readonly VariantScore[]): string {
  const rows = scores.map((s) =>
    `| \`${s.model}\` | ${s.variant} | ${s.validJson}/${s.total} | ${s.tagMatches}/${s.total} | ${s.actionMatches}/${s.total} | ${s.decodeSuccess}/${s.total} | ${s.leakBlocked} | ${s.cachedTokens} |`,
  );
  return [
    '# C9 — Model choice test report',
    '',
    `- **Mode:** \`${mode}\`${mode === 'dry-run' ? ' (synthetic offline run using `FakeOpenRouterTransport`; no network calls, no spend)' : ' (live OpenRouter ZDR run)'}`,
    `- **Run at:** ${runAt}`,
    `- **Synthetic mails:** ${mailCount} (all \`@example.test\`, no real mail)`,
    '',
    '| Model | Variant | Valid JSON | Tag match | Action match | Decoded | Leak blocks | Cached tokens |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## Running for real (owner only)',
    '',
    '```bash',
    'cd server',
    'OPENROUTER_API_KEY=... npm run model-test -- --live --write-report',
    '```',
    '',
    'Every live request enforces `zeroDataRetention: true` (`provider: { data_collection: "deny", zdr: true }`).',
    '',
  ].join('\n');
}
