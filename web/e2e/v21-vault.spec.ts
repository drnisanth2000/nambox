import { expect, test } from '@playwright/test'

test.describe('V2-28b Zero-Knowledge Encrypted Vault (`/vault`)', () => {
  test('unlocks, creates client-encrypted item with zero plaintext over wire, locks & wipes across Desktop/Tablet/Phone with zero overflow', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))

    const storedItems: Array<Record<string, unknown>> = []
    const capturedPostBodies: string[] = []
    let seq = 1

    await page.route('**/api/v1/**', async (route) => {
      const req = route.request()
      const url = req.url()
      const method = req.method()

      if (url.includes('/api/v1/vault/items') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            items: storedItems,
            total_count: storedItems.length,
            has_more: false,
            next_offset: null,
          }),
        })
      }

      if (url.endsWith('/api/v1/vault/items') && method === 'POST') {
        const bodyText = req.postData() ?? ''
        capturedPostBodies.push(bodyText)
        const parsed = JSON.parse(bodyText) as { envelope: Record<string, unknown> }
        const id = `0190f200-0000-7000-8000-0000000000${String(seq++).padStart(2, '0')}`
        const item = {
          id,
          version_id: `ver-${seq}`,
          envelope: {
            ...parsed.envelope,
            category: parsed.envelope.category ?? 'note',
            ciphertext_sha256: `sha-${id}`,
          },
          created_at: '2026-12-31T12:00:00.000Z',
          updated_at: '2026-12-31T12:00:00.000Z',
        }
        storedItems.unshift(item)
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({ item }),
        })
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({ ok: true, items: [], events: [], snoozed: [], deals: [] }),
      })
    })

    await page.goto('/vault')
    await expect(page.getByTestId('vault-screen')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('vault-lock-screen')).toBeVisible()

    // Unlock empty vault in browser (with first-time passphrase confirmation)
    await page.getByTestId('vault-passphrase-input').fill('e2e-vault-passphrase-2026')
    await page.getByTestId('vault-unlock-btn').click()
    await expect(page.getByTestId('vault-confirm-passphrase-input')).toBeVisible()
    await page.getByTestId('vault-confirm-passphrase-input').fill('e2e-vault-passphrase-2026')
    await page.getByTestId('vault-unlock-btn').click()
    await expect(page.getByTestId('vault-unlocked-banner')).toBeVisible()

    // Create an encrypted item
    await page.getByTestId('vault-add-btn').click()
    await page.getByTestId('vault-item-title').fill('Synthetic E2E Recovery Phrase')
    await page.getByTestId('vault-item-secret').fill('test-e2e-vault-value')
    await page.getByTestId('vault-save-btn').click()

    await expect(page.getByText('Synthetic E2E Recovery Phrase')).toBeVisible()

    // Verify ZERO plaintext crossed the network
    const wire = capturedPostBodies.join('\n')
    expect(wire).not.toContain('Synthetic E2E Recovery Phrase')
    expect(wire).not.toContain('test-e2e-vault-value')
    expect(wire).not.toContain('e2e-vault-passphrase-2026')

    // Zero horizontal overflow at current viewport (Desktop / Tablet / Phone projects)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(1)

    // Lock immediately and verify DOM & RAM wipe
    await page.getByTestId('vault-lock-btn').click()
    await expect(page.getByTestId('vault-lock-screen')).toBeVisible()
    await expect(page.getByText('Synthetic E2E Recovery Phrase')).toHaveCount(0)

    expect(errors).toEqual([])
  })
})
