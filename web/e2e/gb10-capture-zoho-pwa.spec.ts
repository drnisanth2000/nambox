import { expect, test } from '@playwright/test'

test.describe('GB10 Quick Capture, PWA Manifest & Adaptive 3-Viewport Polish', () => {
  test('serves valid PWA manifest + icons and renders + New -> Capture / Note with zero horizontal overflow across Desktop, Tablet, and Phone', async ({
    page,
  }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text()
        if (text.includes('failed to connect to websocket') || text.includes('WebSocket connection to')) return
        errors.push(text)
      }
    })

    // Mock POST /api/v1/capture so browser submission works deterministically in stand-in Vite dev server
    await page.route('**/api/v1/capture', async (route) => {
      const body = route.request().postDataJSON() as { text?: string; title?: string }
      const title = body.title?.trim() || (body.text ?? 'Quick Capture').split('\n')[0]!.slice(0, 80)
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          record_id: '01950000-0000-7000-8000-000000000901',
          version_id: '01950000-0000-7000-8000-000000000902',
          event_id: '01950000-0000-7000-8000-000000000903',
          content_hash: 'c'.repeat(64),
          title,
          kind: 'note',
          record_kind: 'capture',
          source_channel: 'web_modal',
          inbox_state: 'triage',
          created_at: '2026-12-23T18:00:00.000Z',
        }),
      })
    })

    await page.goto('/', { waitUntil: 'networkidle' })
    expect(errors).toEqual([])

    // 1. Verify PWA manifest link & asset availability
    const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href')
    expect(manifestHref).toBe('/manifest.webmanifest')

    const manifestRes = await page.request.get('/manifest.webmanifest')
    expect(manifestRes.status()).toBe(200)
    const manifest = (await manifestRes.json()) as {
      name: string
      display: string
      theme_color: string
      icons: Array<{ src: string; sizes: string; type: string }>
    }
    expect(manifest.name).toBe('NamBox')
    expect(manifest.display).toBe('standalone')
    expect(manifest.theme_color).toBe('#1E63E9')
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2)

    for (const icon of manifest.icons) {
      const iconRes = await page.request.get(icon.src)
      expect(iconRes.status()).toBe(200)
    }

    // 2. Verify zero horizontal overflow on main app shell
    const shellOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(shellOverflow.scrollWidth).toBeLessThanOrEqual(shellOverflow.innerWidth + 1)

    // 3. Open + New modal (from visible + New button in header or sidebar)
    const newBtn = page.getByRole('button', { name: /\+?\s*New/i }).first()
    await expect(newBtn).toBeVisible()
    await newBtn.click()

    const modal = page.getByTestId('new-modal')
    await expect(modal).toBeVisible()

    // Switch to Capture / Note tab
    await page.getByTestId('new-modal-tab-capture').click()
    await expect(page.getByTestId('capture-tab-form')).toBeVisible()

    // Zero-field default: options panel hidden initially
    await expect(page.getByTestId('capture-options-panel')).toHaveCount(0)

    // Fill draft, switch to Email tab and back -> draft preserved
    await page.getByTestId('capture-textarea').fill('Follow up with Apex Diagnostics on Ref 4471')
    await page.getByTestId('new-modal-tab-email').click()
    await page.getByTestId('new-modal-tab-capture').click()
    await expect(page.getByTestId('capture-textarea')).toHaveValue(
      'Follow up with Apex Diagnostics on Ref 4471',
    )

    // Expand optional fields and ensure zero overflow / clipping inside modal
    await page.getByTestId('capture-more-options-btn').click()
    await expect(page.getByTestId('capture-options-panel')).toBeVisible()
    await page.getByTestId('capture-workspace-select').selectOption('Clinic')

    const modalBounds = await modal.boundingBox()
    const viewport = page.viewportSize()!
    expect(modalBounds).not.toBeNull()
    expect(modalBounds!.x).toBeGreaterThanOrEqual(-1)
    expect(modalBounds!.x + modalBounds!.width).toBeLessThanOrEqual(viewport.width + 1)

    const modalInnerOverflow = await modal.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }))
    expect(modalInnerOverflow.scrollWidth).toBeLessThanOrEqual(modalInnerOverflow.clientWidth + 1)

    const modalOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(modalOverflow.scrollWidth).toBeLessThanOrEqual(modalOverflow.innerWidth + 1)

    // Submit capture and verify honest Inbox status
    await page.getByTestId('capture-submit-btn').click()
    await expect(page.getByTestId('capture-status')).toContainText('Follow up with Apex Diagnostics')
    expect(errors).toEqual([])
  })
})
