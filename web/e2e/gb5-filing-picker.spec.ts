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
    <title>NamBox GB5 Attachment Filing Picker Harness</title>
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
          React.createElement(
            'div',
            { style: { padding: '12px', maxWidth: '100%', height: '100vh', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' } },
            React.createElement(Inbox),
          ),
        ),
      )
    </script>
  </body>
</html>`
}

test.describe('GB5 FilingPicker in Inbox Right Action Panel', () => {
  test('renders cleanly across viewports, toggles destinations/Edit path/FY/permanent, and blocks Downloads', async ({ page }, testInfo) => {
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

    await page.route('**/__gb4_harness__', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: buildHarnessHtml(viteBrowserHash()),
      })
    })

    await page.goto('/__gb4_harness__', { waitUntil: 'networkidle' })
    const mailList = page.getByRole('list', { name: 'Mail' })
    await expect(mailList.getByText('Invoice for November', { exact: true })).toBeVisible()

    // Open invoice email's Action Panel (inline on desktop, bottom-sheet drawer on tablet/phone).
    await mailList.getByText('Invoice for November', { exact: true }).click()
    if (testInfo.project.name === 'desktop') {
      await expect(page.getByTestId('inbox-right-panel')).toBeVisible()
    } else {
      await expect(page.getByTestId('mobile-action-drawer')).toBeVisible()
    }

    const center = page.getByTestId('proposal-command-center')
    await expect(center).toBeVisible()

    const attachmentCard = center.getByTestId('pipeline-step-2')
    await expect(attachmentCard).toBeVisible()

    // India FY path preview strip is visible beside [Edit path].
    const pathRow = attachmentCard.getByTestId('shared-filing-path-row')
    await expect(pathRow).toBeVisible()
    await expect(pathRow).toContainText(/FY2026-27|FY2025-26/)

    // Google Drive / Local Drive destination toggles inside Card 2.
    const destGroup = attachmentCard.getByRole('group', { name: 'Filing destinations' })
    const gdriveToggle = destGroup.getByRole('button', { name: 'Google Drive' })
    const localToggle = destGroup.getByRole('button', { name: 'Local Drive' })
    await expect(gdriveToggle).toBeVisible()
    await expect(localToggle).toBeVisible()

    const initiallyLocal = (await localToggle.getAttribute('aria-pressed')) === 'true'
    if (!initiallyLocal) {
      await localToggle.click()
      await expect(localToggle).toHaveAttribute('aria-pressed', 'true')
    }
    const initiallyGdrive = (await gdriveToggle.getAttribute('aria-pressed')) === 'true'
    if (!initiallyGdrive) {
      await gdriveToggle.click()
      await expect(gdriveToggle).toHaveAttribute('aria-pressed', 'true')
    }
    await expect(pathRow).toContainText('Drive + Local')

    // [Edit path] inline toggle starts collapsed and expands FilingPicker.
    const editPathBtn = attachmentCard.getByTestId('edit-filing-path-btn')
    const filingBox = attachmentCard.getByTestId('filing-target-box')
    await expect(editPathBtn).toHaveText('Edit path')
    await expect(filingBox).toBeHidden()

    await editPathBtn.click()
    await expect(editPathBtn).toHaveText('Hide editor')
    await expect(filingBox).toBeVisible()

    // India FY rollover check (Mar 31 -> FY2025-26, Apr 1 -> FY2026-27).
    const dateInput = filingBox.getByLabel('Document date')
    await dateInput.fill('2026-03-31')
    await expect(filingBox.getByTestId('filing-fy-badge')).toHaveText('FY2025-26')
    await expect(filingBox.getByTestId('filing-path-preview')).toContainText('FY2025-26')

    await dateInput.fill('2026-04-01')
    await expect(filingBox.getByTestId('filing-fy-badge')).toHaveText('FY2026-27')
    await expect(filingBox.getByTestId('filing-path-preview')).toContainText('FY2026-27')

    // 3-way target toggle inside FilingPicker.
    const pickerDestGroup = filingBox.getByRole('group', { name: 'Filing destination' })
    await pickerDestGroup.getByRole('button', { name: 'Google Drive' }).click()
    await expect(pickerDestGroup.getByRole('button', { name: 'Google Drive' })).toHaveAttribute('aria-pressed', 'true')
    await pickerDestGroup.getByRole('button', { name: 'Both' }).click()
    await expect(pickerDestGroup.getByRole('button', { name: 'Both' })).toHaveAttribute('aria-pressed', 'true')

    // Downloads / Downloads.. blocklist rejection + disabled apply button.
    const folderInput = filingBox.getByLabel('Custom folder path (optional override)')
    const applyBtn = filingBox.getByRole('button', { name: 'Apply to filing draft' })
    await folderInput.fill('~/Downloads/Taxes')
    await expect(filingBox.getByTestId('filing-path-error')).toContainText(/Downloads, Desktop/i)
    await expect(applyBtn).toBeDisabled()

    await folderInput.fill('Clinic/Downloads..')
    await expect(filingBox.getByTestId('filing-path-error')).toContainText(/Downloads, Desktop/i)
    await expect(applyBtn).toBeDisabled()

    await folderInput.fill('')
    await expect(applyBtn).toBeEnabled()

    // Permanent folder toggle + Apply to filing draft sync check.
    await filingBox.getByLabel(/Permanent folder/i).check()
    await expect(filingBox.getByTestId('filing-fy-badge')).toHaveText('Permanent')
    await expect(filingBox.getByTestId('filing-path-preview')).toContainText('/Permanent/')
    await applyBtn.click()
    await expect(pathRow).toContainText('Company/Permanent')

    // Ensure no horizontal page overflow while FilingPicker is expanded across Desktop, Tablet, and Phone.
    const expandedOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(expandedOverflow.scrollWidth).toBeLessThanOrEqual(expandedOverflow.innerWidth + 1)

    // Collapse editor back via inline toggle.
    await editPathBtn.click()
    await expect(editPathBtn).toHaveText('Edit path')
    await expect(filingBox).toBeHidden()

    // Ensure no horizontal page overflow while collapsed at Desktop (1440x900), Tablet (834x1120), or Phone (390x844).
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)

    expect(errors).toEqual([])
  })
})

