import { expect, test } from '@playwright/test'

test.describe('GB5 FilingPicker in Settings', () => {
  test('renders cleanly across viewports, toggles target/FY/permanent, and blocks Downloads', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))

    await page.goto('/settings')
    const section = page.getByRole('region', { name: 'PDF Filing Destination' })
    await expect(section).toBeVisible()

    // Ensure no horizontal page overflow at Desktop (1440x900), Tablet (834x1120), or Phone (390x844).
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)

    // Starts honestly without hardcoded sample date or Drive status claims.
    await expect(section.getByTestId('filing-fy-badge')).toHaveText('Date needed')

    // Select workspace/category + India FY rollover check (Mar 31 -> FY2025-26, Apr 1 -> FY2026-27).
    await section.getByLabel('Workspace').selectOption('Clinic')
    await section.getByLabel('Category').selectOption('Tax & GST')
    const dateInput = section.getByLabel('Document date')
    await dateInput.fill('2026-03-31')
    await expect(section.getByTestId('filing-fy-badge')).toHaveText('FY2025-26')

    await dateInput.fill('2026-04-01')
    await expect(section.getByTestId('filing-fy-badge')).toHaveText('FY2026-27')
    await expect(section.getByTestId('filing-path-preview')).toContainText('Clinic/FY2026-27/Tax & GST/')

    // 3-way target toggle.
    await section.getByRole('button', { name: 'Google Drive' }).click()
    await expect(section.getByRole('button', { name: 'Google Drive' })).toHaveAttribute('aria-pressed', 'true')
    await section.getByRole('button', { name: 'Both' }).click()
    await expect(section.getByRole('button', { name: 'Both' })).toHaveAttribute('aria-pressed', 'true')

    // Downloads / Downloads.. blocklist rejection + disabled submit.
    const folderInput = section.getByLabel('Custom folder path (optional override)')
    await folderInput.fill('~/Downloads/Taxes')
    await expect(section.getByTestId('filing-path-error')).toContainText(/Downloads, Desktop/i)
    await expect(section.getByRole('button', { name: 'Propose Filing' })).toBeDisabled()

    await folderInput.fill('Clinic/Downloads..')
    await expect(section.getByTestId('filing-path-error')).toContainText(/Downloads, Desktop/i)
    await expect(section.getByRole('button', { name: 'Propose Filing' })).toBeDisabled()

    await folderInput.fill('')
    await expect(section.getByRole('button', { name: 'Propose Filing' })).toBeEnabled()

    // Permanent folder toggle.
    await section.getByLabel(/Permanent folder/i).check()
    await expect(section.getByTestId('filing-fy-badge')).toHaveText('Permanent')
    await expect(section.getByTestId('filing-path-preview')).toContainText('Clinic/Permanent/')

    expect(errors).toEqual([])
  })
})
