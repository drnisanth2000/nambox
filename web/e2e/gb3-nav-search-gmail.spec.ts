import { expect, test } from '@playwright/test'

test.describe('GB3 Navigation Shell, ⌘K Search, Gmail Tabs & Last pulled', () => {
  test('renders V2-07 shell across Desktop, Tablet, and Phone with zero errors or overflow', async ({ page }, testInfo) => {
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
    await expect(page).toHaveURL(/\/today/)
    await expect(page.getByRole('heading', { level: 1, name: 'Today' })).toBeVisible()

    // Zero horizontal overflow at Desktop (1440x900), Tablet (834x1120), Phone (390x844).
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)

    // Live Last pulled status chip & manual Refresh button visible across viewports.
    const chip = page.getByTestId('last-pulled-chip')
    await expect(chip).toBeVisible()
    await expect(chip).toContainText(/Last pulled:/i)
    const refreshBtn = page.getByRole('button', { name: 'Refresh mail' })
    await expect(refreshBtn).toBeVisible()
    await refreshBtn.click()
    await expect(chip).toContainText(/Last pulled:\s*Just now/i)

    // Viewport-specific nav checks.
    if (testInfo.project.name === 'phone') {
      const mobileNav = page.getByRole('navigation', { name: 'Mobile navigation' })
      await expect(mobileNav).toBeVisible()
      for (const label of ['Today', 'Inbox', 'MyBox', 'Outbox']) {
        await expect(mobileNav.getByRole('link', { name: label })).toBeVisible()
      }
    } else if (testInfo.project.name === 'desktop') {
      const places = page.getByRole('navigation', { name: 'Places' })
      await expect(places.getByRole('link', { name: 'Today' })).toBeVisible()
      await expect(places.getByRole('link', { name: 'Inbox' })).toBeVisible()
      await expect(places.getByRole('link', { name: 'MyBox' })).toBeVisible()
      await expect(places.getByRole('link', { name: 'Outbox' })).toBeVisible()

      // Collapsible rail on desktop.
      await page.getByRole('button', { name: 'Collapse the sidebar' }).click()
      await expect(page.getByText('Clinic workspace')).toBeHidden()
      await page.getByRole('button', { name: 'Expand the sidebar' }).click()
      await expect(page.getByText('Clinic workspace')).toBeVisible()
    } else {
      // Tablet compact rail starts collapsed and can expand.
      await expect(page.getByText('Clinic workspace')).toBeHidden()
      await page.getByRole('button', { name: 'Expand the sidebar' }).click()
      await expect(page.getByText('Clinic workspace')).toBeVisible()
      await page.getByRole('button', { name: 'Collapse the sidebar' }).click()
    }

    // ⌘K / Search chip opens Command Palette and navigates to Promotions tab.
    await page.getByRole('button', { name: 'Open search' }).click()
    const palette = page.getByRole('dialog', { name: 'Search NamBox' })
    await expect(palette).toBeVisible()
    const searchInput = palette.getByRole('combobox')
    await searchInput.fill('Promotions')
    await searchInput.press('Enter')
    await expect(page).toHaveURL(/\/inbox\?tab=promotions/)

    // Gmail tabs bar (Primary | Promotions | Bin | Spam) with read-only Bin/Spam banners.
    const tablist = page.getByRole('tablist', { name: 'Mail tabs' })
    await expect(tablist).toBeVisible()
    await expect(tablist.getByRole('tab', { name: /Promotions/i })).toHaveAttribute('aria-selected', 'true')

    await tablist.getByRole('tab', { name: /Bin/i }).click()
    await expect(page).toHaveURL(/tab=bin/)
    await expect(page.getByTestId('mail-readonly-banner')).toContainText(/Restore to Inbox/i)

    await tablist.getByRole('tab', { name: /Spam/i }).click()
    await expect(page).toHaveURL(/tab=spam/)
    await expect(page.getByTestId('mail-readonly-banner')).toContainText(/Not Spam/i)

    await tablist.getByRole('tab', { name: /Primary/i }).click()
    await expect(page.getByTestId('mail-readonly-banner')).toBeHidden()

    expect(errors).toEqual([])
  })
})
