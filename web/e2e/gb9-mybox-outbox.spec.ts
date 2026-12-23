import { expect, test } from '@playwright/test'

test.describe('GB9 MyBox Live LifeMap & Editable Outbox Action History Ledger', () => {
  test('renders MyBox (LifeMap | Everything | Notes), Outbox (Scheduled | Queue | Done), and retired V1 redirects across 3 viewports with zero overflow', async ({ page }) => {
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

    const assertNoOverflow = async () => {
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)
    }

    // 1. Legacy V1 routes cleanly redirect to V2-33 destinations
    await page.goto('/today')
    await expect(page).toHaveURL(/\/mybox/)
    await expect(page.getByRole('heading', { level: 1, name: 'MyBox' })).toBeVisible()
    await assertNoOverflow()

    // 2. MyBox LifeMap KPI cards & tabs (LifeMap | Everything | Notes)
    await expect(page.getByTestId('lifemap-kpi-money')).toBeVisible()
    await expect(page.getByTestId('lifemap-kpi-subscriptions')).toBeVisible()
    await expect(page.getByTestId('lifemap-kpi-open-loops')).toBeVisible()
    await expect(page.getByTestId('lifemap-kpi-deals')).toBeVisible()
    await expect(page.getByTestId('lifemap-history-section')).toBeVisible()

    const myboxTabs = page.getByRole('tablist', { name: 'MyBox tabs' })
    await myboxTabs.getByRole('tab', { name: /Everything/ }).click()
    await assertNoOverflow()

    await myboxTabs.getByRole('tab', { name: /Notes/ }).click()
    await assertNoOverflow()

    await myboxTabs.getByRole('tab', { name: 'LifeMap' }).click()
    await assertNoOverflow()

    // 3. Retired /approvals redirects cleanly to Outbox Scheduled tab
    await page.goto('/approvals')
    await expect(page).toHaveURL(/\/outbox\?tab=scheduled/)
    await expect(page.getByRole('heading', { level: 1, name: 'Outbox' })).toBeVisible()

    const outboxTabs = page.getByRole('tablist', { name: 'Outbox tabs' })
    await expect(outboxTabs.getByRole('tab', { name: /Scheduled/ })).toHaveAttribute('aria-selected', 'true')
    await assertNoOverflow()

    // 4. Switch across Running / Queue and Done / History tabs and expand a row
    await outboxTabs.getByRole('tab', { name: /Running \/ Queue/ }).click()
    await assertNoOverflow()

    await outboxTabs.getByRole('tab', { name: /Done \/ History/ }).click()
    const committedCard = page.getByTestId('outbox-item-action-4')
    await expect(committedCard).toBeVisible()
    await committedCard.getByTestId('outbox-expand-action-4').click()
    await expect(committedCard.getByTestId('outbox-drawer-action-4')).toBeVisible()
    await assertNoOverflow()

    // 5. Retired /cleanup and /rules routes redirect cleanly
    await page.goto('/cleanup')
    await expect(page).toHaveURL(/\/inbox/)
    await page.goto('/rules')
    await expect(page).toHaveURL(/\/outbox\?tab=done/)

    expect(errors).toEqual([])
  })
})
