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
    <title>NamBox GB4 Proposal Command Center Harness</title>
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
      import { StandInApi } from '/src/api/standin/StandInApi.ts'
      import { fixedClock } from '/src/api/clock.ts'
      import { ApiProvider } from '/src/app/ApiContext.tsx'
      import { Inbox } from '/src/screens/Inbox/Inbox.tsx'

      const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') })
      const origQuery = api.queryRecords.bind(api)
      api.queryRecords = async (q) => {
        const page = await origQuery(q)
        if (q.kinds[0] !== 'mail') return page
        return {
          ...page,
          rows: page.rows.map((r) => {
            if (r.id !== 'mail-1') return r
            return {
              ...r,
              current: {
                ...r.current,
                body: 'Synthetic invoice for November from VendorOne. Please review attachments.',
                fields: {
                  ...r.current.fields,
                  attachments: [
                    { name: '2026-11-01 VendorOne Invoice.pdf', mime: 'application/pdf', size_bytes: 42000 },
                    { name: 'suspicious_macro.xlsm', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', size_bytes: 19200 },
                    { name: 'runner.exe', mime: 'application/x-msdownload', size_bytes: 84000 },
                  ],
                },
              },
            }
          }),
        }
      }

      ReactDOMClient.createRoot(document.getElementById('root')).render(
        React.createElement(
          ApiProvider,
          { api },
          React.createElement('div', { style: { padding: '12px', maxWidth: '100%', height: '100vh', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' } }, React.createElement(Inbox)),
        ),
      )
    </script>
  </body>
</html>`
}

test('GB4 Inbox accordion, quarantine badges, 5-step pipeline, splitter & 5s Undo', async ({ page }, testInfo) => {
  const reactQuery = viteBrowserHash()
  await page.route('**/__gb4_harness__', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: buildHarnessHtml(reactQuery),
    })
  })

  await page.route('**/api/v1/patient/**', async (route) => {
    const req = route.request()
    const body = req.method() === 'POST' ? (req.postDataJSON() as { classified?: boolean } | null) : null
    const classified = body?.classified ?? true
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        version: {},
        view: {
          isPatientClassified: classified,
          ownerVisible: {
            subject: 'Invoice for November',
            body: 'Synthetic invoice for November from VendorOne. Please review attachments.',
          },
        },
      }),
    })
  })

  await page.goto('/__gb4_harness__', { waitUntil: 'networkidle' })
  const mailList = page.getByRole('list', { name: 'Mail' })
  await expect(mailList.getByText('Invoice for November', { exact: true })).toBeVisible()

  // 1. Expand inline accordion (desktop) or mobile bottom-sheet drawer (tablet/phone)
  await mailList.getByText('Invoice for November', { exact: true }).click()
  if (testInfo.project.name === 'desktop') {
    await expect(page.getByTestId('accordion-body-mail-1')).toBeVisible()
    await expect(page.getByTestId('thumb-quarantine-suspicious_macro.xlsm')).toBeVisible()
    await expect(page.getByTestId('thumb-quarantine-runner.exe')).toBeVisible()
  } else {
    await expect(page.getByTestId('mobile-action-drawer')).toBeVisible()
  }

  // 2. Verify clean 4-card Proposal Command Center is rendered (duplicate standalone Step 4 removed)
  const center = page.getByTestId('proposal-command-center')
  await expect(center).toBeVisible()
  await expect(center.getByTestId('pipeline-step-1')).toBeVisible()
  await expect(center.getByTestId('pipeline-step-2')).toBeVisible()
  await expect(center.getByTestId('pipeline-step-3')).toBeVisible()
  await expect(center.getByTestId('pipeline-step-4')).toHaveCount(0)
  await expect(center.getByTestId('pipeline-step-5')).toBeVisible()
  await expect(center.getByTestId('hazel-rule-preview')).toBeVisible()

  // 3. Desktop splitter drag resize
  if (testInfo.project.name === 'desktop') {
    const panel = page.getByTestId('inbox-right-panel')
    const splitter = page.getByTestId('inbox-splitter')
    const beforeBox = await panel.boundingBox()
    const splitterBox = await splitter.boundingBox()
    expect(beforeBox).not.toBeNull()
    expect(splitterBox).not.toBeNull()
    await page.mouse.move(splitterBox!.x + splitterBox!.width / 2, splitterBox!.y + 20)
    await page.mouse.down()
    await page.mouse.move(splitterBox!.x - 80, splitterBox!.y + 20)
    await page.mouse.up()
    const afterBox = await panel.boundingBox()
    expect(afterBox!.width).toBeGreaterThan(beforeBox!.width + 30)
  }

  // 4. 1-click red Patient / Classified toggle
  const patientToggle = center.getByTestId('patient-classified-toggle')
  await patientToggle.click()
  await expect(patientToggle).toHaveAttribute('aria-pressed', 'true')
  if (testInfo.project.name === 'desktop') {
    await expect(page.getByTestId('phi-owner-banner-mail-1')).toBeVisible()
  }

  // 5. Step 1 Ignore auto-collapses Attachment & Categorisation
  await center.getByRole('radio', { name: 'Ignore' }).click()
  await expect(center.getByTestId('steps-2-4-collapsed')).toBeVisible()

  // 6. 1-click Delete (Ignore & Bin) -> 5s Undo toast -> Undo restores mail
  await center.getByTestId('prime-action-delete').click()
  if (testInfo.project.name !== 'desktop') {
    const closeBtn = page.getByTestId('mobile-drawer-close')
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click()
    }
  }
  await expect(page.getByTestId('undo-toast')).toBeVisible()
  await expect(mailList.getByText('Invoice for November')).toHaveCount(0)
  await page.getByTestId('undo-toast-btn').click()
  await expect(page.getByTestId('undo-toast')).toHaveCount(0)
  await expect(mailList.getByText('Invoice for November', { exact: true })).toBeVisible()

  // 7. Zero horizontal overflow
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(2)
})
