// C9 acceptance: dry-run executes completely offline (no network), checks coded vs real-name
// variants across candidate models, passes leak checks, and renders a Markdown report.
import { describe, expect, it } from 'vitest';
import { DEFAULT_CANDIDATE_MODELS, SYNTHETIC_BENCHMARK_MAILS } from './fixtures.js';
import { runModelTest } from './runner.js';

describe('model choice test (C9)', () => {
  it('runs coded vs real-name dry-run offline with zero leak blocks and renders a report', async () => {
    const report = await runModelTest({ dryRun: true });
    expect(report.mode).toBe('dry-run');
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
});
