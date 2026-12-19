import { expect, test } from '@playwright/test'

test.describe('NamBox viewport smoke (V2-23)', () => {
  test('renders synthetic stand-in workspace cleanly with zero console/page errors and navigates tabs', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })

    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
        errors.push(`HTTP ${res.status()} on ${res.url()}`)
      }
    })

    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

    // Ensure no horizontal page overflow at Desktop (1440x900), Tablet (834x1120), or Phone (390x844).
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)

    // Navigate to Outbox and Inbox (using stand-in synthetic data).
    const outboxLink = page.getByRole('link', { name: /Outbox/i }).first()
    if (await outboxLink.isVisible()) {
      await outboxLink.click()
      await expect(page).toHaveURL(/\/outbox/)
    }

    const inboxLink = page.getByRole('link', { name: /Inbox/i }).first()
    if (await inboxLink.isVisible()) {
      await inboxLink.click()
      await expect(page).toHaveURL(/\/inbox/)
    }

    expect(errors).toEqual([])
  })
})
