// C9 CLI: `npm run model-test -- --dry-run` (offline, CI-safe) or `--live` (owner-only with OPENROUTER_API_KEY).
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HttpOpenRouterTransport } from '../../src/ai/ask/openrouter.js';
import { runModelTest } from './runner.js';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run') || !args.has('--live');
const writeReport = args.has('--write-report');

async function main(): Promise<void> {
  if (!dryRun && !process.env.OPENROUTER_API_KEY) {
    throw new Error('OPENROUTER_API_KEY is required when running with --live');
  }
  const transport = dryRun
    ? undefined
    : new HttpOpenRouterTransport({ getApiKey: async () => process.env.OPENROUTER_API_KEY ?? null });

  const report = await runModelTest({
    dryRun,
    ...(transport ? { transport } : {}),
  });

  if (writeReport) {
    const outPath = resolve(process.cwd(), '../docs/superpowers/specs/2026-12-15-model-choice-report.md');
    writeFileSync(outPath, report.markdown, 'utf8');
  }
  process.stdout.write(report.markdown);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
