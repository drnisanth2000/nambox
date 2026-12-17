// C9 acceptance: dry-run executes completely offline (no network), checks coded vs real-name
// variants across candidate models, passes leak checks, and renders a Markdown report.
import { describe, expect, it } from 'vitest';
import { FakeOpenRouterTransport } from '../../src/ai/ask/openrouter.js';
import { DEFAULT_CANDIDATE_MODELS, SYNTHETIC_BENCHMARK_MAILS } from './fixtures.js';
import { runModelTest } from './runner.js';

describe('model choice test (C9)', () => {
  it('runs coded vs real-name dry-run offline with zero leak blocks and renders a report', async () => {
    const report = await runModelTest({ dryRun: true });
    expect(report.mode).toBe('dry-run');
    expect(report.runAt).toBe('2027-02-01T09:00:00.000Z');
    expect(report.mailCount).toBe(SYNTHETIC_BENCHMARK_MAILS.length);
    expect(report.scores).toHaveLength(DEFAULT_CANDIDATE_MODELS.length * 2);
    for (const s of report.scores) {
      expect(s.leakBlocked).toBe(0);
      expect(s.validJson).toBe(s.total);
      expect(s.tagMatches).toBe(s.total);
      expect(s.actionMatches).toBe(s.total);
      expect(s.decodeSuccess).toBe(s.total);
    }
    expect(report.markdown).toContain('# C9 — Model choice test report');
    expect(report.markdown).toContain('coded');
    expect(report.markdown).toContain('real_name');
  });

  it('gives real_name baseline a real-name prompt, uses current time in live mode, penalizes extra tags, and checks suggested tag decoding', async () => {
    const mail = SYNTHETIC_BENCHMARK_MAILS[0]!;
    const seenSystems: string[] = [];
    const transport = new FakeOpenRouterTransport((req) => {
      seenSystems.push(req.messages[0]!.content);
      const isCoded = req.messages[0]!.content.includes('coded mail');
      const parsed = isCoded ? (JSON.parse(req.messages[1]!.content) as { parties: { code: string }[] }) : null;
      const validCode = parsed?.parties[0]?.code ?? 'PERSON_a';
      return {
        content: JSON.stringify({
          // Expected tag + unexpected extra tag containing an unknown code in coded mode.
          tags: [...mail.expectedTags, isCoded ? 'Followup PERSON_unknown99' : 'UnexpectedExtra'],
          action: mail.expectedAction,
          summary: isCoded ? `Summary for ${validCode}.` : 'Summary for real name.',
        }),
        usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 50 },
      };
    });

    const before = Date.now();
    const report = await runModelTest({
      dryRun: false,
      models: ['test/model'],
      mails: [mail],
      transport,
    });
    const after = Date.now();

    // Live runAt defaults to current execution time, not the fixed dry-run date.
    const runAtMs = Date.parse(report.runAt);
    expect(runAtMs).toBeGreaterThanOrEqual(before - 1000);
    expect(runAtMs).toBeLessThanOrEqual(after + 1000);

    // Coded prompt asks for codes; real_name baseline asks for real names (not codes).
    expect(seenSystems).toHaveLength(2);
    expect(seenSystems[0]).toContain('Use ONLY the codes given in the mail payload');
    expect(seenSystems[1]).not.toContain('Use ONLY the codes');
    expect(seenSystems[1]).toContain('Use the real names given in the mail payload');

    const codedScore = report.scores.find((s) => s.variant === 'coded')!;
    const realScore = report.scores.find((s) => s.variant === 'real_name')!;

    // Extra suggested tag prevents a tag match in both variants.
    expect(codedScore.tagMatches).toBe(0);
    expect(realScore.tagMatches).toBe(0);

    // Unknown code in a suggested tag fails coded decodeSuccess even when summary decodes cleanly.
    expect(codedScore.decodeSuccess).toBe(0);
    expect(realScore.decodeSuccess).toBe(1);
  });
});
