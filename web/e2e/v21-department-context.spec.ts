import { expect, test } from '@playwright/test'

test.describe('V2-38 Department Context Overlays & Proposal-Gated Update Context? Diffs', () => {
  test('renders DepartmentContextSection in Settings across Desktop/Tablet/Phone, saves overlay, and approves pending diff with zero console errors or horizontal overflow', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))

    const overlays = [
      {
        id: 'e2e-ov-1',
        version_id: 'v-1',
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Accounts & GST',
        summary: 'Handle vendor invoices and monthly GST filings.',
        pinned_facts: ['Verify GSTIN before filing'],
        word_count: 7,
        updated_by_owner: true,
        updated_at: '2026-12-30T10:00:00Z',
      },
    ]

    let diffs = [
      {
        proposal: {
          id: '0190e000-0000-7000-8000-00000000e2e1',
          action_type: 'context.update_diff',
          params: {},
          action_hash: 'b'.repeat(64),
          state: 'pending',
          origin: 'agent',
          on_behalf_of: null,
          rationale: 'Add quarterly TDS checklist to Accounts overlay',
          expires_at: '2026-12-31T23:59:00Z',
          about_record_id: 'e2e-ov-1',
          created_at: '2026-12-31T10:00:00Z',
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
        },
        diff: {
          target_kind: 'department',
          workspace_key: 'company',
          department_key: 'accounts',
          title: 'Accounts & GST',
          before_text: 'Handle vendor invoices and monthly GST filings.',
          after_text: 'Handle vendor invoices, monthly GST filings, and quarterly TDS checks.',
          removed_lines: ['Handle vendor invoices and monthly GST filings.'],
          added_lines: ['Handle vendor invoices, monthly GST filings, and quarterly TDS checks.'],
          rationale: 'Add quarterly TDS checklist to Accounts overlay',
        },
      },
    ]

    await page.route('**/api/v1/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()

      if (url.includes('/api/v1/context/departments') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ overlays }),
        })
      }
      if (url.includes('/api/v1/context/departments') && method === 'PUT') {
        const body = route.request().postDataJSON() as Record<string, unknown>
        const created = {
          id: 'e2e-ov-2',
          version_id: 'v-2',
          workspace_key: String(body.workspace_key),
          department_key: String(body.department_key),
          title: String(body.title),
          summary: String(body.summary),
          pinned_facts: Array.isArray(body.pinned_facts) ? body.pinned_facts : [],
          word_count: 5,
          updated_by_owner: true,
          updated_at: '2026-12-31T12:00:00Z',
        }
        overlays.push(created as (typeof overlays)[number])
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(created),
        })
      }
      if (url.includes('/api/v1/context/diffs') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ diffs }),
        })
      }
      if (url.includes('/api/v1/actions/') && url.endsWith('/approve') && method === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...diffs[0]!.proposal, state: 'approved' }),
        })
      }
      if (url.includes('/api/v1/context/diffs/') && url.endsWith('/apply') && method === 'POST') {
        diffs = []
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            proposal_id: '0190e000-0000-7000-8000-00000000e2e1',
            record_id: 'e2e-ov-1',
            version_id: 'v-3',
            target_kind: 'department',
            workspace_key: 'company',
            department_key: 'accounts',
            applied_at: '2026-12-31T12:05:00Z',
          }),
        })
      }
      // Graceful stubs for other Settings cards in StandIn Vite preview
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      })
    })

    await page.goto('/settings')

    const section = page.getByTestId('department-context-section')
    await expect(section).toBeVisible()
    await expect(page.getByTestId('dept-overlay-company-accounts')).toBeVisible()
    await expect(page.getByTestId('context-diff-card-0190e000-0000-7000-8000-00000000e2e1')).toBeVisible()

    // Approve & apply the pending context diff
    await page.getByTestId('approve-diff-0190e000-0000-7000-8000-00000000e2e1').click()
    await expect(page.getByTestId('no-pending-context-diffs')).toBeVisible()

    // Create a new department overlay
    await page.getByLabel('Workspace key').fill('company')
    await page.getByLabel('Department key').fill('procurement')
    await page.getByLabel('Overlay title').fill('Procurement')
    await page.getByLabel('Department context summary').fill('Collect three vendor quotes before issuing PO.')
    await page.getByTestId('save-dept-overlay-btn').click()
    await expect(page.getByTestId('dept-overlay-company-procurement')).toBeVisible()

    // Check zero horizontal overflow on current viewport
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    expect(overflow).toBe(false)
    expect(errors).toEqual([])
  })
})
