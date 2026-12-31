import { expect, test } from '@playwright/test'

test.describe('W2-5 Dedicated Left-Sidebar Finance Screen (W2-D3)', () => {
  test('renders Finance tab across Desktop/Tablet/Phone with all 4 sub-tabs, zero console errors, and zero horizontal overflow', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))

    // Stub optional live API endpoints cleanly so StandIn Vite preview runs with zero 404 console noise
    await page.route('**/api/v1/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/api/v1/accounting/connectors')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            connectors: [
              { provider: 'zoho_books', display_name: 'Zoho Books', status: 'ready', supports_approval_flow: true },
              { provider: 'odoo', display_name: 'Odoo', status: 'stub', supports_approval_flow: false },
              { provider: 'tally_prime', display_name: 'Tally Prime (later)', status: 'stub', supports_approval_flow: false },
            ],
          }),
        })
      }
      if (url.includes('/api/v1/finance/imprint/recipes') && route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            recipes: [
              {
                id: 'e2e-imprint-1',
                version_id: 'v-1',
                subtype: 'imprint_pdf_recipe',
                recipe_name: 'Harbour Diagnostic Standard Invoice',
                vendor_name: 'Harbour Diagnostic Supplies Pvt Ltd',
                status: 'active',
                consecutive_overrides: 0,
                last_override_reason: null,
                created_at: '2026-12-10T09:00:00Z',
                updated_at: '2026-12-14T09:00:00Z',
                demoted_at: null,
              },
            ],
          }),
        })
      }
      if (url.includes('/api/v1/finance/imprint/recipes/e2e-imprint-1/demote')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            recipe: {
              id: 'e2e-imprint-1',
              version_id: 'v-2',
              subtype: 'imprint_pdf_recipe',
              recipe_name: 'Harbour Diagnostic Standard Invoice',
              vendor_name: 'Harbour Diagnostic Supplies Pvt Ltd',
              status: 'demoted',
              consecutive_overrides: 2,
              last_override_reason: 'owner_reset_from_finance_tab',
              created_at: '2026-12-10T09:00:00Z',
              updated_at: '2026-12-14T09:10:00Z',
              demoted_at: '2026-12-14T09:10:00Z',
            },
          }),
        })
      }
      if (url.includes('/api/v1/finance/reconcile')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            matched: [
              {
                statement_row: {
                  row_id: 'stmt-row-1',
                  date: '2026-11-01',
                  amount_paise: 814_200,
                  direction: 'debit',
                  description: 'NEFT HARBOUR DIAGNOSTIC SUPPLIES #001',
                  reference_no: 'UTR2611011000',
                },
                recorded: {
                  record_id: 'rec-e2e-1',
                  date: '2026-11-01',
                  amount_paise: 814_200,
                  direction: 'debit',
                  counterparty: 'Harbour Diagnostic Supplies',
                  reference_no: 'UTR2611011000',
                  record_kind: 'money',
                  workspace: 'Company A/c',
                  title: 'Harbour Diagnostic Invoice',
                },
                score: 98,
                date_diff_days: 0,
                reason: 'Exact amount + UTR match',
              },
            ],
            missing_receipt: [],
            unexplained_debit: [],
            unmatched_recorded: [],
            summary: {
              workspace: 'Company A/c',
              fy: 'FY2026-27',
              truncated: false,
              date_window_days: 3,
              unexplained_threshold_paise: 1_000_000,
              statement_row_count: 1,
              skipped_out_of_fy_count: 0,
              recorded_count: 1,
              matched_count: 1,
              matched_total_paise: 814_200,
              missing_receipt_count: 0,
              missing_receipt_total_paise: 0,
              unexplained_debit_count: 0,
              unexplained_debit_total_paise: 0,
              unmatched_recorded_count: 0,
              unmatched_recorded_total_paise: 0,
              statement_total_paise: 814_200,
            },
          }),
        })
      }
      if (url.includes('/api/v1/zoho/deals') && url.includes('/advance') && route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { target_stage?: string }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            record_id: '00000000-0000-7000-8000-000000000901',
            version_id: 'ver-e2e-2',
            stage: body?.target_stage ?? 'cost_receipt',
          }),
        })
      }
      if (url.includes('/api/v1/zoho/deals') && url.includes('/propose-filing') && route.request().method() === 'POST') {
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            deal: { record_id: '00000000-0000-7000-8000-000000000901', stage: 'cost_receipt', zoho_filing_state: 'pending_approval' },
            action_proposal: { id: 'prop-e2e-1', action_type: 'zoho.file_deal', state: 'pending' },
          }),
        })
      }
      if (url.includes('/api/v1/zoho/deals') && route.request().method() === 'POST') {
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            record_id: '00000000-0000-7000-8000-000000000901',
            version_id: 'ver-e2e-1',
            title: 'Harbour Diagnostic Supplies · HDS-2026-0412',
            customer_name: 'Harbour Diagnostic Supplies Pvt Ltd',
            stage: 'payment_received',
            margin: {
              sale_amount_paise: 814_200,
              vendor_cost_paise: 690_000,
              gst_fees_paise: 124_200,
              net_margin_paise: 0,
              margin_percent_bps: 0,
            },
            invoice_number: 'HDS-2026-0412',
            po_number: 'PO-2026-118',
            phone_context_note: null,
            zoho_filing_proposal_id: null,
            zoho_filing_state: 'not_proposed',
            zoho_filing_receipt: null,
            completed_at: null,
            notes: '',
            workspace: 'Company A/c',
          }),
        })
      }
      if (url.includes('/api/v1/zoho/deals')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ deals: [], has_more: false, stages: [] }),
        })
      }
      if (url.includes('/api/v1/settings/pdf-unlock')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ allow_server_pdf_unlock: false }),
        })
      }
      if (url.includes('/api/v1/views/snoozed') || url.includes('/api/v1/calendar/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ total_count: 0, items: [] }),
        })
      }
      if (url.includes('/api/v1/settings/taxonomy')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ workspaces: [], nb_labels: [], tags: [] }),
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    })

    const assertNoOverflow = async () => {
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1)
    }

    // 1. Navigate to /finance and verify Invoices & Bills split view
    await page.goto('/finance')
    await expect(page.getByRole('heading', { level: 1, name: 'Finance' })).toBeVisible()
    await expect(page.getByTestId('finance-invoice-detail')).toBeVisible()
    await expect(page.getByTestId('finance-pdf-preview')).toBeVisible()
    await expect(page.getByTestId('finance-invoice-grand-total')).toHaveText('₹8,142.00')
    await assertNoOverflow()

    // Approve & Queue creates §11 proposal cleanly
    await page.getByTestId('finance-approve-queue-btn').click()
    await expect(page.getByTestId('finance-notice')).toBeVisible()
    await assertNoOverflow()

    // 2. Bank Statements split view (120 rows + sticky 6-way bar)
    await page.getByTestId('finance-tab-statements').click()
    await expect(page.getByTestId('finance-statement-6way-bar')).toBeVisible()
    await expect(page.getByTestId('stmt-row-count')).toHaveText('120 / 120')
    await expect(page.getByTestId('stmt-6way-status')).toContainText('6/6 Passed')
    await assertNoOverflow()

    // 3. Reconciliation sub-tab (Personal A/c vs Company A/c isolation + Run Reconciliation)
    await page.getByTestId('finance-tab-reconciliation').click()
    await expect(page.getByTestId('recon-workspace-select')).toBeVisible()
    await expect(page.getByTestId('recon-fy-select')).toBeVisible()
    await page.getByTestId('recon-run-btn').click()
    await expect(page.getByTestId('recon-matched-table')).toBeVisible()
    await assertNoOverflow()

    // 4. Learned Layouts (Imprint) sub-tab + Reset / Demote
    await page.getByTestId('finance-tab-imprint').click()
    await expect(page.getByTestId('imprint-recipe-e2e-imprint-1')).toBeVisible()
    await page.getByTestId('imprint-demote-btn-e2e-imprint-1').click()
    await expect(page.getByTestId('imprint-status-e2e-imprint-1')).toContainText('Demoted')
    await assertNoOverflow()

    expect(errors).toEqual([])
  })
})
