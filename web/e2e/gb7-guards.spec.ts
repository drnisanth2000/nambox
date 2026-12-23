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
    <title>NamBox GB7 GuardBanners Harness</title>
  </head>
  <body>
    <div id="root" style="padding: 16px; max-width: 960px; margin: 0 auto; box-sizing: border-box;"></div>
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
      import { GuardBanners } from '/src/components/GuardBanners/index.ts'

      const dedupFixture = {
        is_duplicate: true,
        layer: 'l1_exact',
        match_kind: 'repeat_reminder',
        confidence: 0.96,
        matched_record_id: 'rec-orig-bill-1',
        matched_subject: 'Coastal Utility Electricity Bill INV-2026-8841 (Nov 2026)',
        matched_occurred_at: '2026-11-06T07:00:00Z',
        period_conflict: false,
        incoming_period: '2026-11',
        matched_period: '2026-11',
        tfidf_score: null,
        l3_invoked: false,
        reason: 'Repeat reminder from coastalutility.example.test sharing reference inv:2026-8841.',
        choices: [
          { id: 'delete_only', label: 'Delete only — already recorded', description: 'Create Bin proposal.' },
          { id: 'update_and_delete', label: 'Update existing record & delete', description: 'Merge & Bin.' },
          { id: 'not_duplicate', label: 'Not a duplicate', description: 'Keep separate.' },
        ],
      }

      const mixedSenderFixture = {
        sender: 'alerts@coastalbank.example.test',
        sender_domain: 'coastalbank.example.test',
        is_trusted_sender: true,
        sub_intent: 'transactional',
        compound_key: 'alerts@coastalbank.example.test::transactional',
        transactional_anchors: [
          { kind: 'account_last4', label: 'Account or card last-4' },
          { kind: 'inr_amount', label: 'INR / ₹ amount' },
        ],
        confidence: 0.99,
        threshold_required: 0.95,
        proposed_disposition: 'bin',
        effective_disposition: 'keep',
        allowed: false,
        spam_blocked: false,
        warning_level: 'danger',
        warning_title: 'Trusted sender — transactional anchor detected',
        warning_detail: 'Blocked Bin routing because this message contains: Account or card last-4, INR / ₹ amount.',
      }

      const initialSpamFixture = {
        scanned_at: '2026-12-22T10:00:00Z',
        folder: '[Gmail]/Spam',
        read_only_examine: true,
        remote_images_blocked: 2,
        total_inspected: 2,
        rescue_count: 1,
        spoofed_count: 1,
        candidates: [
          {
            id: 'gm-verified-1',
            uid: 101,
            gmail_id: 'gm-verified-1',
            sender: 'statements@coastalbank.example.test',
            sender_domain: 'coastalbank.example.test',
            subject: 'CoastalBank Statement December 2026 A/c XX4471',
            received_at: '2026-12-22T08:30:00Z',
            safe_snippet: 'Your December 2026 statement for A/c XX4471 is attached.',
            remote_images_blocked: 0,
            auth: {
              spf: 'pass',
              dkim: 'pass',
              dmarc: 'pass',
              header_from_domain: 'coastalbank.example.test',
              dkim_domain: 'coastalbank.example.test',
              spf_domain: 'coastalbank.example.test',
              alignment_mismatch: false,
            },
            spoof_status: 'verified',
            spoof_reason: null,
            rescue_recommended: true,
            rescue_blocked: false,
            rescue_reason: 'Authenticated mail (SPF/DKIM/DMARC verified) from trusted sender coastalbank.example.test.',
            proposal_id: null,
            action_hash: null,
            dismissed: false,
          },
          {
            id: 'gm-spoofed-2',
            uid: 102,
            gmail_id: 'gm-spoofed-2',
            sender: 'alerts@companybank.example.test',
            sender_domain: 'companybank.example.test',
            subject: 'Urgent NetBanking KYC Verification',
            received_at: '2026-12-22T08:45:00Z',
            safe_snippet: 'Verify your account now.',
            remote_images_blocked: 2,
            auth: {
              spf: 'fail',
              dkim: 'fail',
              dmarc: 'fail',
              header_from_domain: 'companybank.example.test',
              dkim_domain: null,
              spf_domain: 'badactor.example.test',
              alignment_mismatch: true,
            },
            spoof_status: 'spoofed',
            spoof_reason: 'Spoofed sender blocked (DMARC failed; DKIM failed; SPF fail). Do not rescue.',
            rescue_recommended: false,
            rescue_blocked: true,
            rescue_reason: 'Spoofed sender blocked (DMARC failed; DKIM failed; SPF fail). Do not rescue.',
            proposal_id: null,
            action_hash: null,
            dismissed: false,
          },
        ],
      }

      function Harness() {
        const [selectedChoice, setSelectedChoice] = React.useState(null)
        const [openedOriginal, setOpenedOriginal] = React.useState('')
        const [spamScan, setSpamScan] = React.useState(initialSpamFixture)

        return React.createElement(
          'div',
          null,
          React.createElement(GuardBanners, {
            dedup: dedupFixture,
            selectedDedupChoice: selectedChoice,
            onChooseDedup: (choice) => setSelectedChoice(choice),
            onOpenOriginalRecord: (id) => setOpenedOriginal(id),
            mixedSender: mixedSenderFixture,
            spamRescue: spamScan,
            onProposeSpamRescue: (cand) => {
              setSpamScan((prev) => ({
                ...prev,
                candidates: prev.candidates.map((c) =>
                  c.id === cand.id ? { ...c, proposal_id: 'prop-unspam-1' } : c,
                ),
              }))
            },
          }),
          React.createElement('output', { 'data-testid': 'harness-opened-original' }, openedOriginal),
        )
      }

      ReactDOMClient.createRoot(document.getElementById('root')).render(React.createElement(Harness))
    </script>
  </body>
</html>`
}

test.describe('GB7 GuardBanners (Dedup 3-option strip, Trusted-Sender badge & Spam Rescue pill)', () => {
  test('renders cleanly with zero overflow across Desktop/Tablet/Phone and enforces guard interactions', async ({ page }) => {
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
    await page.route('**/gb7-guards-harness', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildHarnessHtml(viteBrowserHash()) }),
    )

    await page.goto('/gb7-guards-harness')

    // All 3 guard surfaces visible
    await expect(page.getByTestId('dedup-guard-banner')).toBeVisible()
    await expect(page.getByTestId('mixed-sender-badge')).toBeVisible()
    await expect(page.getByTestId('spam-rescue-pill')).toBeVisible()

    // Zero horizontal overflow before interaction
    const overflowBefore = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowBefore.scrollWidth).toBeLessThanOrEqual(overflowBefore.innerWidth + 1)

    // 1. History Dedup 3-option strip + original record link
    await page.getByTestId('dedup-original-link').click()
    await expect(page.getByTestId('harness-opened-original')).toHaveText('rec-orig-bill-1')

    await page.getByTestId('dedup-choice-delete_only').click()
    await expect(page.getByTestId('dedup-choice-delete_only')).toHaveAttribute('aria-pressed', 'true')

    // 2. Trusted-sender warning badge shows transactional anchors
    await expect(page.getByTestId('mixed-sender-anchors')).toContainText('Account or card last-4')
    await expect(page.getByTestId('mixed-sender-anchors')).toContainText('INR / ₹ amount')

    // 3. Spam Rescue pill expands to show verified rescue proposal button & red spoofed block
    await page.getByTestId('spam-rescue-toggle').click()
    await expect(page.getByTestId('spam-rescue-drawer')).toBeVisible()
    await expect(page.getByTestId('spam-spoof-badge-gm-spoofed-2')).toContainText('Rescue blocked')
    await expect(page.getByTestId('spam-propose-btn-gm-spoofed-2')).toHaveCount(0)

    await page.getByTestId('spam-propose-btn-gm-verified-1').click()
    await expect(page.getByTestId('spam-proposed-badge-gm-verified-1')).toBeVisible()

    // Zero horizontal overflow after expanding drawer
    const overflowAfter = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflowAfter.scrollWidth).toBeLessThanOrEqual(overflowAfter.innerWidth + 1)

    // Dismiss quiet pill
    await page.getByTestId('spam-rescue-dismiss-pill').click()
    await expect(page.getByTestId('spam-rescue-pill')).toHaveCount(0)

    expect(errors).toEqual([])
  })
})
