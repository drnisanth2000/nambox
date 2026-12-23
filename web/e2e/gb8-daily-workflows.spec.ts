import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

const SPEC_DIR = dirname(fileURLToPath(import.meta.url))

function viteBrowserHash(): string {
  try {
    const raw = readFileSync(resolve(SPEC_DIR, '../node_modules/.vite/deps/_metadata.json'), 'utf8')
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
    <title>NamBox GB8 Daily Workflows Harness</title>
    <style>
      .gb8-harness {
        max-width: 960px;
        margin: 0 auto;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 16px;
        box-sizing: border-box;
      }
      .gb8-harness__bar {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        align-items: center;
      }
    </style>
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
      import { NewModal, UpiNotePrompt, ReadDigestCard, OpenLoopPill } from '/src/components/NewModal/index.ts'
      import { DEFAULT_SYNTHETIC_SEND_AS } from '/src/api/workflows.ts'

      function Gb8Harness() {
        const [open, setOpen] = React.useState(false)
        return React.createElement(
          'main',
          { className: 'gb8-harness' },
          React.createElement(
            'div',
            { className: 'gb8-harness__bar' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'nb-btn-primary',
                onClick: () => setOpen(true),
                'data-testid': 'open-new-modal-btn',
              },
              '+ New',
            ),
          ),
          React.createElement(UpiNotePrompt, {
            recordId: 'upi-e2e-1',
            baseVersionId: 'ver-1',
            displayLabel: 'Snack Corner · ₹250',
            initialCategory: 'Food & Dining',
            onSave: async (payload) => ({
              record_id: payload.record_id,
              workspace: 'Personal',
              canonical_fields: { upi_note: payload.note, upi_category: payload.category },
            }),
          }),
          React.createElement(ReadDigestCard, {
            digest: {
              record_id: 'dig-e2e-1',
              bullets: [
                'Clinic hours extend by 30 minutes starting Monday.',
                'Lab courier pickup shifts to 5:30 PM on weekdays.',
                'Quarterly calibration certificates are ready for review.',
              ],
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 600000).toISOString(),
              ephemeral: true,
              retained_in_outbox: false,
            },
            onIgnoreAndBin: async (recordId) => ({
              record_id: recordId,
              tombstone_body: '',
              retained_body: false,
              retained_summary: false,
              retained_digest: false,
              ephemeral_digest_flushed: true,
            }),
          }),
          React.createElement(OpenLoopPill, {
            loop: {
              record_id: 'loop-e2e-1',
              url: 'https://pay.coastalutility.example.test/bills/4471',
              domain: 'pay.coastalutility.example.test',
              label: 'Open Link ↗',
              verified: true,
              waiting_on: 'Waiting for Receipt',
              expected_merchant: 'Coastal Utility',
              expected_amount_inr: 1840,
            },
          }),
          React.createElement(NewModal, {
            open,
            onClose: () => setOpen(false),
            emailProps: {
              sendAsIdentities: DEFAULT_SYNTHETIC_SEND_AS,
              onPropose: async (payload) => ({
                action_type: payload.retention === 'save_gmail_draft' ? 'mail.save_draft' : 'mail.new',
                retention: payload.retention,
                retained_body: payload.retention === 'keep_full_body',
                retained_summary: payload.retention === 'keep_short_summary',
                waiting_for_reply_days: payload.waiting_for_reply_days ?? null,
                due_at: payload.waiting_for_reply_days ? '2026-12-28T00:00:00.000Z' : null,
              }),
            },
          }),
        )
      }

      ReactDOMClient.createRoot(document.getElementById('root')).render(
        React.createElement(Gb8Harness),
      )
    </script>
  </body>
</html>`
}

test.describe('GB8 Daily Workflows: + New -> Email composer & inline Personal UPI prompt', () => {
  test('verifies + New -> Email composer, verified send-as, 4 retention choices, and inline Personal UPI note prompt across 3 viewports', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text()
        if (text.includes('failed to connect to websocket') || text.includes('WebSocket connection to')) return
        errors.push(text)
      }
    })

    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))
    // Warm up Vite's dep optimizer so _metadata.json has the current browserHash.
    await page.request.get('/')
    await page.route('**/gb8-workflows-harness', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildHarnessHtml(viteBrowserHash()) }),
    )

    await page.goto('/gb8-workflows-harness', { waitUntil: 'networkidle' })
    expect(errors).toEqual([])

    // 1. Verify inline Personal UPI note prompt (Snack Corner · ₹250)
    await expect(page.getByTestId('upi-note-prompt')).toBeVisible()
    await expect(page.getByTestId('upi-display-label')).toHaveText('Snack Corner · ₹250')
    await page.getByTestId('upi-note-input').fill('Evening tea & snacks')
    await page.getByTestId('upi-category-select').selectOption('Food & Dining')
    await page.getByRole('button', { name: 'Save Note' }).click()
    await expect(page.getByTestId('upi-note-status')).toContainText('Food & Dining')

    // 2. Verify Read & Digest -> Ignore & Bin and Open Loop pill
    await expect(page.getByTestId('read-digest-card')).toBeVisible()
    await page.getByTestId('ignore-and-bin-btn').click()
    await expect(page.getByTestId('ignore-and-bin-status')).toContainText('zero body or summary retained')
    await expect(page.getByTestId('open-loop-link')).toHaveText('Open Link ↗')
    await expect(page.getByTestId('open-loop-status')).toHaveText('Waiting for Receipt')

    // Ensure zero horizontal overflow before opening modal
    const overflowBefore = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowBefore.scrollWidth).toBeLessThanOrEqual(overflowBefore.innerWidth + 1)

    // 3. Open + New -> Email modal
    await page.getByTestId('open-new-modal-btn').click()
    await expect(page.getByTestId('new-modal')).toBeVisible()
    await expect(page.getByTestId('compose-email-form')).toBeVisible()

    // Verified send-as switches per workspace
    await expect(page.getByTestId('send-as-select')).toHaveValue('personal@example.test')
    await page.getByLabel('Workspace').selectOption('Company')
    await expect(page.getByTestId('send-as-select')).toHaveValue('company@example.test')

    // All 4 retention choices visible & selectable
    await expect(page.getByTestId('retention-option-keep_short_summary')).toBeVisible()
    await expect(page.getByTestId('retention-option-keep_full_body')).toBeVisible()
    await expect(page.getByTestId('retention-option-dont_retain')).toBeVisible()
    await expect(page.getByTestId('retention-option-save_gmail_draft')).toBeVisible()

    await page.getByTestId('retention-option-dont_retain').click()
    await page.getByLabel(/Waiting for Reply/i).check()
    await page.getByTestId('waiting-days-input').fill('4')

    await page.getByLabel('To', { exact: true }).fill('vendor@example.test')
    await page.getByLabel('Subject', { exact: true }).fill('Invoice Ref 4471')
    await page.getByLabel('Message', { exact: true }).fill('Please share the PDF receipt for Ref 4471.')
    await page.getByRole('button', { name: 'Propose Email' }).click()

    await expect(page.getByTestId('compose-email-status')).toContainText('Zero body or summary will be retained')
    await expect(page.getByTestId('compose-email-status')).toContainText('Waiting for Reply (4d)')

    // Ensure zero horizontal overflow with modal open across Desktop/Tablet/Phone
    const overflowAfter = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowAfter.scrollWidth).toBeLessThanOrEqual(overflowAfter.innerWidth + 1)
    expect(errors).toEqual([])
  })
})
