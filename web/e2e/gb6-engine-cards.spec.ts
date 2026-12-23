import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

function viteBrowserHash(): string {
  try {
    const raw = readFileSync(resolve(process.cwd(), 'node_modules/.vite/deps/_metadata.json'), 'utf8')
    const parsed = JSON.parse(raw) as { browserHash?: string }
    return parsed.browserHash ? `?v=${parsed.browserHash}` : ''
  } catch {
    return ''
  }
}

function buildHarnessHtml(reactQuery: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>NamBox GB6 Study Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module">
      import RefreshRuntime from '/@react-refresh'
      RefreshRuntime.injectIntoGlobalHook(window)
      window.$RefreshReg$ = () => {}
      window.$RefreshSig$ = () => (type) => type
      window.__vite_plugin_react_preamble_installed__ = true
    </script>
    <script type="module">
      import ReactDOMClient from '/node_modules/.vite/deps/react-dom_client.js${reactQuery}'
      import React from '/node_modules/.vite/deps/react.js${reactQuery}'
      import '/src/theme/tokens.css'
      import { Study } from '/src/screens/Study/Study.tsx'
      import { ContextCardPiiBlockedError } from '/src/api/router.ts'

      const status = {
        shadow_mode: true,
        ml_threshold: 0.85,
        dm_threshold: 0.85,
        zdr_enforced: true,
        pinned_decision_model: 'openai/gpt-4o-mini-2024-07-18',
        pinned_generative_model: 'anthropic/claude-3.5-haiku-20241022',
        ml_override_count: 0,
        dm_override_count: 0,
        ml_consecutive_overrides: 0,
        dm_consecutive_overrides: 0,
        drift_alert: false,
        last_drift_tighten_at: null,
      }

      const undecided = {
        mail_id: 'e2e-mail-1',
        in_study: true,
        study_mode: 'three_way',
        blind_all: false,
        decided: false,
        options: [
          { label: 'Option A', engine: null, status: 'completed', choice: { tags: ['Company'], action: 'archive' }, matched: null, latency_ms: null, cost_micros: null },
          { label: 'Option B', engine: null, status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, matched: null, latency_ms: null, cost_micros: null },
          { label: 'Option C', engine: null, status: 'paused', choice: null, matched: null, latency_ms: null, cost_micros: null },
        ],
        outcomes: null,
        option_map: null,
        chosen_option: null,
        protocol_deviations: [],
      }

      const scorecard = {
        total_enrolled: 4,
        total_decided: 3,
        complete_three_engine_rows: 2,
        incomplete_rows: 1,
        per_engine: {
          generative_llm: { matched: 1, missed: 1, skipped: 1, match_rate: 0.5, median_latency_ms: 420, total_cost_micros: 1200 },
          decision_model: { matched: 2, missed: 1, skipped: 0, match_rate: 0.6667, median_latency_ms: 145, total_cost_micros: 900 },
          local_ml_rules: { matched: 1, missed: 2, skipped: 0, match_rate: 0.3333, median_latency_ms: 0.4, total_cost_micros: 0 },
        },
        eight_subset_matrix: {
          all_three: 1, gen_and_decision: 0, gen_and_ml: 0, decision_and_ml: 0,
          only_gen: 0, only_decision: 1, only_ml: 0, none: 0,
        },
        complete_denominator: 2,
        total_cost_micros: 2100,
        protocol_deviation_count: 1,
        denominator_note: '2 complete 3-engine rows in 8-subset denominator; 1 incomplete row(s) with skipped/null engine outcomes excluded.',
      }

      const contextCards = [
        {
          id: 'ctx-1',
          version_id: 'v-1',
          workspace_key: 'company',
          title: 'Company operations',
          summary: 'Vendor invoices and statutory reminders are routed to Company without personal names.',
          pinned_facts: ['Monthly GST closes on schedule'],
          word_count: 12,
          updated_by_owner: true,
          updated_at: '2026-12-22T10:00:00Z',
        },
      ]

      ReactDOMClient.createRoot(document.getElementById('root')).render(
        React.createElement(Study, {
          mailId: 'e2e-mail-1',
          initialStatus: status,
          initialCard: undecided,
          initialScorecard: scorecard,
          initialContextCards: contextCards,
          onDecide: async (choice, chosenOption) => ({
            ...undecided,
            decided: true,
            chosen_option: chosenOption,
            option_map: { 'Option A': 'decision_model', 'Option B': 'local_ml_rules', 'Option C': 'generative_llm' },
            outcomes: { generative_llm_matched: null, decision_model_matched: true, local_ml_rules_matched: false },
            options: [
              { label: 'Option A', engine: 'decision_model', status: 'completed', choice: { tags: ['Company'], action: 'archive' }, matched: true, latency_ms: 145, cost_micros: 300 },
              { label: 'Option B', engine: 'local_ml_rules', status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, matched: false, latency_ms: 0.4, cost_micros: 0 },
              { label: 'Option C', engine: 'generative_llm', status: 'paused', choice: null, matched: null, latency_ms: 0, cost_micros: 0 },
            ],
          }),
          onSaveContextCard: async (input) => {
            if (/\\d{4}\\s?\\d{4}\\s?\\d{4}/.test(input.summary)) {
              throw new ContextCardPiiBlockedError('Blocked by strict PII check', ['aadhaar'])
            }
            return {
              id: 'ctx-1',
              version_id: 'v-2',
              ...input,
              word_count: input.summary.trim().split(/\\s+/).length,
              updated_by_owner: true,
              updated_at: '2026-12-22T10:05:00Z',
            }
          },
        }),
      )
    </script>
  </body>
</html>`
}

test.describe('GB6 EngineCards, Smart Router pill & ContextCardsPanel', () => {
  test('renders cleanly across Desktop/Tablet/Phone, auto-collapses on decide, and blocks PII saves', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text()
        // Ignore Vite dev-server HMR WebSocket noise in headless sandboxed Chromium.
        if (text.includes('failed to connect to websocket') || text.includes('WebSocket connection to')) return
        errors.push(text)
      }
    })

    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))
    await page.route('**/gb6-study-harness', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildHarnessHtml(viteBrowserHash()) }),
    )

    await page.goto('/gb6-study-harness')
    await expect(page.getByTestId('router-status-pill')).toBeVisible()
    await expect(page.getByTestId('router-status-pill')).toContainText('ZDR pinned')
    await expect(page.getByTestId('engine-card-option-a')).toHaveAttribute('data-collapsed', 'false')
    await expect(page.getByTestId('engine-card-option-b')).toHaveAttribute('data-collapsed', 'false')
    await expect(page.getByTestId('engine-card-option-c')).toHaveAttribute('data-collapsed', 'false')
    await expect(page.getByTestId('study-scorecard')).toBeVisible()
    await expect(page.getByTestId('context-cards-panel')).toBeVisible()

    // Ensure zero horizontal overflow across Desktop (1440x900), Tablet (834x1120), Phone (390x844).
    const overflowBefore = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowBefore.scrollWidth).toBeLessThanOrEqual(overflowBefore.innerWidth + 1)

    // Choose Option A -> all 3 engine cards auto-collapse and reveal identities.
    await page.getByRole('button', { name: 'Choose Option A' }).click()
    await expect(page.getByTestId('engine-card-option-a')).toHaveAttribute('data-collapsed', 'true')
    await expect(page.getByTestId('engine-card-option-b')).toHaveAttribute('data-collapsed', 'true')
    await expect(page.getByTestId('engine-card-option-c')).toHaveAttribute('data-collapsed', 'true')
    await expect(page.getByTestId('engine-identity-Option A')).toContainText('Decision Model')

    // Context Cards inline strict PII error alert.
    await page.getByLabel(/Summary/i).fill('Unsafe synthetic ID 2345 6789 0123')
    await page.getByRole('button', { name: 'Save context card' }).click()
    await expect(page.getByTestId('context-card-error')).toContainText('aadhaar')

    const overflowAfter = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowAfter.scrollWidth).toBeLessThanOrEqual(overflowAfter.innerWidth + 1)
    expect(errors).toEqual([])
  })
})
