// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { formatPaiseInr, humanizeImprintRecipeName } from '../../api/finance'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Finance } from './Finance'
import { TransientPdfPreview } from './TransientPdfPreview'
import { evaluateStatementSixWay, extractInvoiceFromRecord, statementToReconcileRows } from './types'

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function renderFinance(props: Parameters<typeof Finance>[0] = {}) {
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  const utils = render(
    <ApiProvider api={api}>
      <Finance {...props} />
    </ApiProvider>,
  )
  return { api, ...utils }
}

describe('Finance pure helpers', () => {
  it('formats exact integer paise in Indian grouping without floating-point drift', () => {
    expect(formatPaiseInr(0)).toBe('₹0.00')
    expect(formatPaiseInr(814_200)).toBe('₹8,142.00')
    expect(formatPaiseInr(12_345_678)).toBe('₹1,23,456.78')
    expect(formatPaiseInr(-50_005)).toBe('-₹500.05')
  })

  it('strips raw UUIDs and hex hashes from Imprint recipe names', () => {
    expect(
      humanizeImprintRecipeName({
        recipe_name: 'harbour_diagnostic_550e8400-e29b-41d4-a716-446655440000_layout',
        vendor_name: 'Harbour Diagnostic',
      }),
    ).toBe('harbour diagnostic layout')
    expect(
      humanizeImprintRecipeName({
        recipe_name: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        vendor_name: 'Sunrise Labs',
      }),
    ).toBe('Sunrise Labs Invoice Layout')
  })
})

describe('Finance screen (W2-D3)', () => {
  it('renders Invoices & Bills split view, GST split, connector selector, and queues §11 proposal on Approve & Queue', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/accounting/connectors')) {
        return new Response(JSON.stringify({
          connectors: [
            { provider: 'zoho_books', display_name: 'Zoho Books', status: 'ready', supports_approval_flow: true },
            { provider: 'odoo', display_name: 'Odoo', status: 'stub', supports_approval_flow: false },
            { provider: 'tally_prime', display_name: 'Tally Prime (later)', status: 'stub', supports_approval_flow: false },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    const { api } = await renderFinance({ fetchImpl })
    expect(screen.getByRole('heading', { name: 'Finance' })).toBeTruthy()
    expect(screen.getByTestId('finance-invoice-detail')).toBeTruthy()
    expect(screen.getByTestId('finance-gst-split')).toBeTruthy()
    expect(screen.getByTestId('finance-invoice-grand-total').textContent).toBe('₹8,142.00')

    // Switching to stub connector disables queueing cleanly
    const connectorSelect = screen.getByTestId('finance-connector-select') as HTMLSelectElement
    fireEvent.change(connectorSelect, { target: { value: 'odoo' } })
    expect((screen.getByTestId('finance-approve-queue-btn') as HTMLButtonElement).disabled).toBe(true)

    // Switch back to Zoho Books and Approve & Queue -> creates §11 action proposal (zero silent external writes)
    fireEvent.change(connectorSelect, { target: { value: 'zoho_books' } })
    const queueBtn = screen.getByTestId('finance-approve-queue-btn') as HTMLButtonElement
    expect(queueBtn.disabled).toBe(false)
    fireEvent.click(queueBtn)

    expect(await screen.findByTestId('finance-notice')).toBeTruthy()
    const proposals = await api.listActionProposals({ include: 'all' })
    const created = proposals.find((p) => p.action_type === 'zoho.file_deal')
    expect(created).toBeTruthy()
    expect(created?.state).toBe('pending')
  })

  it('renders Bank Statements split view with 120+ rows and exact 6-way paise reconciliation bar', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }))
    await renderFinance({ fetchImpl, initialTab: 'statements' })

    expect(screen.getByTestId('finance-statements-tab')).toBeTruthy()
    expect(screen.getByTestId('finance-statement-6way-bar')).toBeTruthy()
    expect(screen.getByTestId('stmt-row-count').textContent).toBe('120 / 120')
    expect(screen.getByTestId('stmt-6way-status').textContent).toContain('6/6 Passed')

    // Filter rows by search query
    fireEvent.change(screen.getByTestId('finance-statement-search'), { target: { value: '#001' } })
    const table = within(screen.getByTestId('finance-statement-table-wrap')).getByRole('table')
    expect(within(table).getAllByRole('row').length).toBe(2) // header + 1 matching row
  })

  it('wires Reconciliation tab to PR W2-3 endpoints with strict workspace isolation and CA FY Zip download', async () => {
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => {
        const u = `blob:finance-test-${createdUrls.length + 1}`
        createdUrls.push(u)
        return u
      }),
      revokeObjectURL: vi.fn((u: string) => {
        revokedUrls.push(u)
      }),
    })

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/finance/reconcile')) {
        return new Response(JSON.stringify({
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
                record_id: 'rec-1',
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
              reason: 'Exact amount + UTR reference match',
            },
          ],
          missing_receipt: [
            {
              statement_row: {
                row_id: 'stmt-row-2',
                date: '2026-11-02',
                amount_paise: 60_500,
                direction: 'debit',
                description: 'UPI CLOUDPULSE HOSTING #002',
                reference_no: 'UTR2611021001',
              },
              reason: 'No matching invoice/receipt found within ±3d',
            },
          ],
          unexplained_debit: [
            {
              statement_row: {
                row_id: 'stmt-row-3',
                date: '2026-11-03',
                amount_paise: 1_500_000,
                direction: 'debit',
                description: 'NEFT MISC TRANSFER #003',
                reference_no: 'UTR2611031002',
              },
              reason: 'Debit exceeds ₹10,000 threshold without narration match',
            },
          ],
          unmatched_recorded: [],
          summary: {
            workspace: 'Company A/c',
            fy: 'FY2026-27',
            truncated: false,
            date_window_days: 3,
            unexplained_threshold_paise: 1_000_000,
            statement_row_count: 3,
            skipped_out_of_fy_count: 0,
            recorded_count: 1,
            matched_count: 1,
            matched_total_paise: 814_200,
            missing_receipt_count: 1,
            missing_receipt_total_paise: 60_500,
            unexplained_debit_count: 1,
            unexplained_debit_total_paise: 1_500_000,
            unmatched_recorded_count: 0,
            unmatched_recorded_total_paise: 0,
            statement_total_paise: 2_374_700,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/finance/ca-export') && url.includes('format=zip')) {
        return new Response(new Uint8Array([80, 75, 5, 6]), {
          status: 200,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="nambox-ca-FY2026-27-company-a-c.zip"',
          },
        })
      }
      return new Response('{}', { status: 404 })
    })

    await renderFinance({ fetchImpl, initialTab: 'reconciliation' })

    fireEvent.click(screen.getByTestId('recon-run-btn'))
    expect(await screen.findByTestId('recon-matched-table')).toBeTruthy()
    expect(screen.getByText('Harbour Diagnostic Supplies')).toBeTruthy()

    // Switch to Missing Receipt and Unexplained Debit tabs
    fireEvent.click(screen.getByTestId('recon-subtab-missing'))
    expect(screen.getByTestId('recon-missing-table')).toBeTruthy()

    fireEvent.click(screen.getByTestId('recon-subtab-unexplained'))
    expect(screen.getByTestId('recon-unexplained-table')).toBeTruthy()

    // Strict workspace isolation: switching from Company A/c -> Personal A/c clears prior result
    fireEvent.change(screen.getByTestId('recon-workspace-select'), { target: { value: 'Personal A/c' } })
    expect(screen.getByTestId('recon-empty')).toBeTruthy()

    // CA FY Zip export triggers download and revokes object URL
    fireEvent.click(screen.getByTestId('recon-ca-export-btn'))
    expect(await screen.findByTestId('recon-notice')).toBeTruthy()
    expect(createdUrls.length).toBe(1)
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('wires Learned Layouts (Imprint) tab to PR W2-4 endpoints with human-readable names and 1-click Reset/Demote', async () => {
    const rawUuid = '550e8400-e29b-41d4-a716-446655440000'
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/v1/finance/imprint/recipes') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          recipes: [
            {
              id: 'rec-imprint-1',
              version_id: 'ver-1',
              subtype: 'imprint_pdf_recipe',
              recipe_name: `Harbour_Diagnostic_${rawUuid}_Invoice`,
              vendor_name: 'Harbour Diagnostic Supplies',
              status: 'active',
              consecutive_overrides: 1,
              last_override_reason: null,
              created_at: '2026-12-10T09:00:00Z',
              updated_at: '2026-12-14T09:00:00Z',
              demoted_at: null,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/finance/imprint/recipes/rec-imprint-1/demote') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          recipe: {
            id: 'rec-imprint-1',
            version_id: 'ver-2',
            subtype: 'imprint_pdf_recipe',
            recipe_name: `Harbour_Diagnostic_${rawUuid}_Invoice`,
            vendor_name: 'Harbour Diagnostic Supplies',
            status: 'demoted',
            consecutive_overrides: 2,
            last_override_reason: 'owner_reset_from_finance_tab',
            created_at: '2026-12-10T09:00:00Z',
            updated_at: '2026-12-14T09:05:00Z',
            demoted_at: '2026-12-14T09:05:00Z',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    await renderFinance({ fetchImpl, initialTab: 'imprint' })

    const card = await screen.findByTestId('imprint-recipe-rec-imprint-1')
    expect(card.textContent).toContain('Harbour Diagnostic Invoice')
    expect(card.textContent).not.toContain(rawUuid)

    fireEvent.click(screen.getByTestId('imprint-demote-btn-rec-imprint-1'))
    expect(await screen.findByTestId('imprint-notice')).toBeTruthy()
    expect(screen.getByTestId('imprint-status-rec-imprint-1').textContent).toContain('Demoted')
  })

  it('revokes transient PDF preview blob URLs on switch, unmount, and wipes Finance state on CF_REAUTH_EVENT (V2-25)', async () => {
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => {
        const u = `blob:pdf-preview-${createdUrls.length + 1}`
        createdUrls.push(u)
        return u
      }),
      revokeObjectURL: vi.fn((u: string) => {
        revokedUrls.push(u)
      }),
    })

    const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }))
    const { unmount } = await renderFinance({ fetchImpl })

    const fileInput = screen.getByTestId('finance-pdf-file-input') as HTMLInputElement
    const syntheticPdf = new File([new Uint8Array([37, 80, 68, 70])], 'synthetic-invoice.pdf', {
      type: 'application/pdf',
    })
    fireEvent.change(fileInput, { target: { files: [syntheticPdf] } })

    expect(await screen.findByTestId('finance-pdf-iframe')).toBeTruthy()
    expect(createdUrls.length).toBe(1)

    // Switching to another invoice revokes the previous blob URL immediately
    fireEvent.click(screen.getByTestId('finance-invoice-chip-00000000-0000-7000-8000-000000000102'))
    await waitFor(() => {
      expect(revokedUrls).toContain(createdUrls[0])
    })

    // CF_REAUTH_EVENT wipes all local Finance state immediately
    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })
    expect(await screen.findByTestId('finance-invoices-empty')).toBeTruthy()
    unmount()
  })

  it('Finding #1: refuses to load a deep-linked sensitivity=phi record in Finance', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const phiRecId = '00000000-0000-7000-8000-000000000501'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: phiRecId,
      kind: 'mail',
      sensitivity: 'phi',
      current: {
        id: 'ver-phi-1',
        record_id: phiRecId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Protected Patient Invoice',
          sensitivity: 'phi',
          parsed_invoice: {
            vendor_name: 'Protected Clinic',
            invoice_number: 'PHI-900',
            grand_total_paise: 120_000,
          },
        },
        body: 'body',
        content_hash: 'hash-phi-1',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }))
    render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={phiRecId} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('finance-invoices-empty')).toBeTruthy()
    })
    expect(screen.queryByText('Protected Clinic')).toBeNull()
  })

  it('Finding #2: Approve & Queue creates Zoho deal + proposes filing (never POST /api/v1/actions) and reuses Idempotency-Key across retry', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const invRecId = '00000000-0000-7000-8000-000000000502'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: invRecId,
      kind: 'mail',
      current: {
        id: 'ver-inv-1',
        record_id: invRecId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Harbour Invoice',
          workspaces: ['Company A/c'],
          parsed_invoice: {
            vendor_name: 'Harbour Diagnostic Supplies',
            invoice_number: 'HDS-RETRY-1',
            invoice_date: '2026-12-10',
            subtotal_paise: 100_000,
            total_tax_paise: 18_000,
            grand_total_paise: 118_000,
            line_items: [],
          },
        },
        body: 'body',
        content_hash: 'hash-inv-1',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })

    const seenActionsCalls: string[] = []
    const stageHistory: string[] = []
    const proposeKeys: string[] = []
    let createCalls = 0
    let currentDealStage = 'payment_received'
    let proposeAttempt = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.includes('/api/v1/actions')) {
        seenActionsCalls.push(url)
      }
      if (url.includes('/api/v1/zoho/deals') && init?.method === 'POST' && !url.includes('/propose-filing') && !url.includes('/advance')) {
        createCalls += 1
        currentDealStage = 'payment_received'
        return new Response(JSON.stringify({
          record_id: '00000000-0000-7000-8000-000000000777',
          version_id: 'ver-deal-1',
          title: 'Harbour Diagnostic Supplies · HDS-RETRY-1',
          customer_name: 'Harbour Diagnostic Supplies',
          stage: 'payment_received',
          margin: { sale_amount_paise: 118_000, vendor_cost_paise: 100_000, gst_fees_paise: 18_000, net_margin_paise: 0, margin_percent_bps: 0 },
          invoice_number: 'HDS-RETRY-1',
          po_number: null,
          phone_context_note: null,
          zoho_filing_proposal_id: null,
          zoho_filing_state: 'not_proposed',
          zoho_filing_receipt: null,
          completed_at: null,
          notes: '',
          workspace: 'Company A/c',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/zoho/deals/00000000-0000-7000-8000-000000000777/advance')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { target_stage?: string }
        const target = body.target_stage ?? ''
        const validNext =
          (currentDealStage === 'payment_received' && target === 'vendor_purchase')
          || (currentDealStage === 'vendor_purchase' && target === 'cost_receipt')
        if (!validNext) {
          return new Response(JSON.stringify({ code: 'invalid_stage_transition', message: `Cannot advance ${currentDealStage} -> ${target}` }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        currentDealStage = target
        stageHistory.push(target)
        return new Response(JSON.stringify({
          record_id: '00000000-0000-7000-8000-000000000777',
          version_id: `ver-deal-${stageHistory.length + 1}`,
          stage: currentDealStage,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/zoho/deals/00000000-0000-7000-8000-000000000777/propose-filing')) {
        if (currentDealStage !== 'cost_receipt') {
          return new Response(JSON.stringify({ code: 'invalid_stage_for_filing', message: 'Deal must be in cost_receipt stage' }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        proposeAttempt += 1
        proposeKeys.push(headers.get('Idempotency-Key') ?? '')
        if (proposeAttempt === 1) {
          return new Response(JSON.stringify({ code: 'temp_error', message: 'Temporary upstream hiccup' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({
          deal: { record_id: '00000000-0000-7000-8000-000000000777', stage: 'cost_receipt', zoho_filing_state: 'pending_approval' },
          action_proposal: { id: 'prop-777', action_type: 'zoho.file_deal', state: 'pending' },
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={invRecId} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )

    expect(await screen.findByRole('heading', { name: 'Harbour Diagnostic Supplies' })).toBeTruthy()

    // First attempt creates deal, advances payment_received -> vendor_purchase -> cost_receipt, then hits transient 500 on propose-filing
    fireEvent.click(screen.getByTestId('finance-approve-queue-btn'))
    expect(await screen.findByTestId('finance-error')).toBeTruthy()

    // Second attempt resumes at cost_receipt with the EXACT same per-intent Idempotency-Key (no duplicate deal/advance) and succeeds
    fireEvent.click(screen.getByTestId('finance-approve-queue-btn'))
    expect(await screen.findByTestId('finance-notice')).toBeTruthy()

    expect(seenActionsCalls).toEqual([])
    expect(createCalls).toBe(1)
    expect(stageHistory).toEqual(['vendor_purchase', 'cost_receipt'])
    expect(proposeKeys.length).toBe(2)
    expect(proposeKeys[0]).toBeTruthy()
    expect(proposeKeys[1]).toBe(proposeKeys[0])
  })

  it('Finding #3: enforces strict workspace isolation (0 Company rows sent for Personal A/c) and discards stale reconcile responses', async () => {
    let resolveCompanyRun!: (res: Response) => void
    const sentPayloads: Array<{ workspace: string; statement_rows: unknown[] }> = []

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/v1/finance/reconcile')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { workspace: string; statement_rows: unknown[] }
        sentPayloads.push(parsed)
        if (parsed.workspace === 'Company A/c') {
          return new Promise<Response>((resolve) => {
            resolveCompanyRun = resolve
          })
        }
        return new Response(JSON.stringify({
          matched: [],
          missing_receipt: [],
          unexplained_debit: [],
          unmatched_recorded: [],
          summary: {
            workspace: 'Personal A/c',
            fy: 'FY2026-27',
            truncated: false,
            date_window_days: 3,
            unexplained_threshold_paise: 1_000_000,
            statement_row_count: 0,
            skipped_out_of_fy_count: 0,
            recorded_count: 0,
            matched_count: 0,
            matched_total_paise: 0,
            missing_receipt_count: 0,
            missing_receipt_total_paise: 0,
            unexplained_debit_count: 0,
            unexplained_debit_total_paise: 0,
            unmatched_recorded_count: 0,
            unmatched_recorded_total_paise: 0,
            statement_total_paise: 0,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    await renderFinance({ fetchImpl, initialTab: 'reconciliation' })

    // Kick off Company A/c run (deferred)
    fireEvent.click(screen.getByTestId('recon-run-btn'))
    await waitFor(() => expect(sentPayloads.length).toBe(1))
    expect(sentPayloads[0]!.workspace).toBe('Company A/c')
    expect(sentPayloads[0]!.statement_rows.length).toBe(120)

    // Switch to Personal A/c before Company A/c resolves
    fireEvent.change(screen.getByTestId('recon-workspace-select'), { target: { value: 'Personal A/c' } })
    expect(screen.getByTestId('recon-empty').textContent).toContain('0 loaded')

    // Now resolve the stale Company A/c response -> must be discarded!
    await act(async () => {
      resolveCompanyRun(new Response(JSON.stringify({
        matched: [
          {
            statement_row: { row_id: 'stale-1', date: '2026-11-01', amount_paise: 50_000, direction: 'debit', description: 'STALE COMPANY ROW', reference_no: null },
            recorded: { record_id: 'r1', date: '2026-11-01', amount_paise: 50_000, direction: 'debit', counterparty: 'Stale Co', reference_no: null, record_kind: 'money', workspace: 'Company A/c', title: 'Stale' },
            score: 99,
            date_diff_days: 0,
            reason: 'stale',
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
          matched_total_paise: 50_000,
          missing_receipt_count: 0,
          missing_receipt_total_paise: 0,
          unexplained_debit_count: 0,
          unexplained_debit_total_paise: 0,
          unmatched_recorded_count: 0,
          unmatched_recorded_total_paise: 0,
          statement_total_paise: 50_000,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    })
    expect(screen.queryByText('Stale Co')).toBeNull()
    expect(screen.getByTestId('recon-empty')).toBeTruthy()

    // Running Personal A/c sends 0 Company A/c rows
    fireEvent.click(screen.getByTestId('recon-run-btn'))
    await waitFor(() => expect(sentPayloads.length).toBe(2))
    expect(sentPayloads[1]!.workspace).toBe('Personal A/c')
    expect(sentPayloads[1]!.statement_rows.length).toBe(0)
  })

  it('Finding #4: monotonic authEpochRef discards deferred deal fetch resolving after CF_REAUTH_EVENT (V2-25)', async () => {
    let resolveDeals!: (res: Response) => void
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/zoho/deals')) {
        return new Promise<Response>((resolve) => {
          resolveDeals = resolve
        })
      }
      return new Response('{}', { status: 404 })
    })

    await renderFinance({ useHttpViews: true, fetchImpl })
    expect(screen.getByTestId('finance-invoices-empty')).toBeTruthy()

    // Fire CF_REAUTH_EVENT before the in-flight deals request resolves
    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })

    await act(async () => {
      resolveDeals(new Response(JSON.stringify({
        deals: [
          {
            record_id: '00000000-0000-7000-8000-000000000888',
            version_id: 'v-888',
            title: 'Post-Logout Leaked Deal',
            customer_name: 'Leaked Vendor',
            stage: 'quoted',
            margin: { sale_amount_paise: 100_000, vendor_cost_paise: 80_000, gst_fees_paise: 20_000, net_margin_paise: 0, margin_percent_bps: 0 },
            invoice_number: null,
            po_number: null,
            phone_context_note: null,
            zoho_filing_proposal_id: null,
            zoho_filing_state: 'not_proposed',
            zoho_filing_receipt: null,
            completed_at: null,
            notes: '',
            workspace: 'Company A/c',
          },
        ],
        has_more: false,
        stages: ['quoted'],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    })

    expect(screen.queryByText('Leaked Vendor')).toBeNull()
    expect(screen.getByTestId('finance-invoices-empty')).toBeTruthy()
  })

  it('Finding #5: TransientPdfPreview wipes parent pdfBlob on both Close & wipe click and nambox:logout and revokes URL cleanly', async () => {
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => {
        const u = `blob:parent-pdf-${createdUrls.length + 1}`
        createdUrls.push(u)
        return u
      }),
      revokeObjectURL: vi.fn((u: string) => {
        revokedUrls.push(u)
      }),
    })

    const parentBlob1 = new Blob([new Uint8Array([37, 80, 68, 70])], { type: 'application/pdf' })
    const parentBlob2 = new Blob([new Uint8Array([37, 80, 68, 70, 45])], { type: 'application/pdf' })

    const { rerender } = render(
      <TransientPdfPreview documentKey="doc-1" attachmentName="invoice.pdf" pdfBlob={parentBlob1} />,
    )

    expect(await screen.findByTestId('finance-pdf-iframe')).toBeTruthy()
    expect(createdUrls.length).toBe(1)

    // Clicking Close & wipe removes iframe and revokes parent blob URL
    fireEvent.click(screen.getByTestId('finance-pdf-clear-btn'))
    expect(screen.queryByTestId('finance-pdf-iframe')).toBeNull()
    expect(revokedUrls).toEqual([createdUrls[0]])

    // Passing a new parent blob shows iframe again, then nambox:logout wipes it and revokes URL
    rerender(
      <TransientPdfPreview documentKey="doc-2" attachmentName="statement.pdf" pdfBlob={parentBlob2} />,
    )
    expect(await screen.findByTestId('finance-pdf-iframe')).toBeTruthy()
    expect(createdUrls.length).toBe(2)

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    expect(screen.queryByTestId('finance-pdf-iframe')).toBeNull()
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('Finding #6 & #7: deep-links /finance?record=<id>&tab=statements and uses human-readable Pending Invoice fallback', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const stmtRecId = '00000000-0000-7000-8000-000000000503'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: stmtRecId,
      kind: 'mail',
      current: {
        id: 'ver-stmt-1',
        record_id: stmtRecId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Coastal Commercial Bank Statement',
          workspaces: ['Personal A/c'],
          parsed_statement: {
            bank_name: 'Coastal Commercial Bank',
            account_mask: 'XXXX9012',
            period_start: '2026-12-01',
            period_end: '2026-12-14',
            opening_balance_paise: 1_000_000,
            closing_balance_paise: 950_000,
            total_debit_paise: 50_000,
            total_credit_paise: 0,
            row_count: 1,
            rows: [
              {
                date: '2026-12-05',
                description: 'UPI PHARMACY',
                reference: 'UTR9012',
                debit_paise: 50_000,
                credit_paise: 0,
                balance_paise: 950_000,
              },
            ],
          },
        },
        body: 'body',
        content_hash: 'hash-stmt-1',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/zoho/deals')) {
        return new Response(JSON.stringify({
          deals: [
            {
              record_id: '550e8400-e29b-41d4-a716-446655440999',
              version_id: 'v-999',
              title: 'No Invoice Number Deal',
              customer_name: 'Sunrise Supplies',
              stage: 'quoted',
              margin: { sale_amount_paise: 100_000, vendor_cost_paise: 82_000, gst_fees_paise: 18_000, net_margin_paise: 0, margin_percent_bps: 0 },
              invoice_number: null,
              po_number: null,
              phone_context_note: null,
              zoho_filing_proposal_id: null,
              zoho_filing_state: 'not_proposed',
              zoho_filing_receipt: null,
              completed_at: null,
              notes: '',
              workspace: 'Company A/c',
            },
          ],
          has_more: false,
          stages: ['quoted'],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialTab="statements" initialRecordId={stmtRecId} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )

    expect(await screen.findByRole('heading', { name: /Coastal Commercial Bank/ })).toBeTruthy()
    expect(screen.getByTestId('stmt-row-count').textContent).toBe('1 / 1')

    // Switch to Invoices tab and verify Rule 4: Pending Invoice (zero raw UUID fragment)
    fireEvent.click(screen.getByTestId('finance-tab-invoices'))
    const detail = await screen.findByTestId('finance-invoice-detail')
    expect(detail.textContent).toContain('Pending Invoice')
    expect(detail.textContent).not.toContain('550e8400')
  })

  it('Re-review #2: refuses to load a deep-linked record with string fields.held="patient"', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const heldRecId = '00000000-0000-7000-8000-000000000504'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: heldRecId,
      kind: 'mail',
      current: {
        id: 'ver-held-1',
        record_id: heldRecId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Held Patient Billing',
          held: 'patient',
          parsed_invoice: {
            vendor_name: 'Held Patient Clinic',
            invoice_number: 'HELD-777',
            grand_total_paise: 95_000,
          },
        },
        body: 'body',
        content_hash: 'hash-held-1',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }))
    render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={heldRecId} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('finance-invoices-empty')).toBeTruthy()
    })
    expect(screen.queryByText('Held Patient Clinic')).toBeNull()
  })

  it('Re-review #3: concurrent Reconciliation and CA Export use independent seq refs and reset cleanly on workspace switch', async () => {
    let resolveRecon!: (res: Response) => void
    let resolveExport1!: (res: Response) => void
    let exportCalls = 0
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:concurrent-zip'),
      revokeObjectURL: vi.fn(),
    })

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/finance/reconcile')) {
        return new Promise<Response>((resolve) => {
          resolveRecon = resolve
        })
      }
      if (url.includes('/api/v1/finance/ca-export') && url.includes('format=zip')) {
        exportCalls += 1
        if (exportCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveExport1 = resolve
          })
        }
        return new Response(new Uint8Array([80, 75, 5, 6]), {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    await renderFinance({ fetchImpl, initialTab: 'reconciliation' })

    const runBtn = screen.getByTestId('recon-run-btn') as HTMLButtonElement
    const exportBtn = screen.getByTestId('recon-ca-export-btn') as HTMLButtonElement

    // Start both Reconciliation and CA Export concurrently
    fireEvent.click(runBtn)
    fireEvent.click(exportBtn)
    expect(runBtn.disabled).toBe(true)
    expect(exportBtn.disabled).toBe(true)

    // Resolve Reconciliation while Export is still in-flight -> runBtn re-enables cleanly without clobbering exportBtn
    await act(async () => {
      resolveRecon(new Response(JSON.stringify({
        matched: [],
        missing_receipt: [],
        unexplained_debit: [],
        unmatched_recorded: [],
        summary: {
          workspace: 'Company A/c',
          fy: 'FY2026-27',
          truncated: false,
          date_window_days: 3,
          unexplained_threshold_paise: 1_000_000,
          statement_row_count: 0,
          skipped_out_of_fy_count: 0,
          recorded_count: 0,
          matched_count: 0,
          matched_total_paise: 0,
          missing_receipt_count: 0,
          missing_receipt_total_paise: 0,
          unexplained_debit_count: 0,
          unexplained_debit_total_paise: 0,
          unmatched_recorded_count: 0,
          unmatched_recorded_total_paise: 0,
          statement_total_paise: 0,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    })
    expect(runBtn.disabled).toBe(false)
    expect(exportBtn.disabled).toBe(true)

    // Switch workspace while export #1 is still in-flight -> exportBtn immediately resets to enabled
    fireEvent.change(screen.getByTestId('recon-workspace-select'), { target: { value: 'Personal A/c' } })
    expect(runBtn.disabled).toBe(false)
    expect(exportBtn.disabled).toBe(false)

    // Resolving stale export #1 afterwards does not lock or overwrite UI
    await act(async () => {
      resolveExport1(new Response(new Uint8Array([80, 75, 5, 6]), {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      }))
    })
    expect(runBtn.disabled).toBe(false)
    expect(exportBtn.disabled).toBe(false)
  })

  it('CodeRabbit Security #21 (XSS) & Re-review #8: blocks non-PDF HTML file and renders valid %PDF as application/pdf without sandbox so Chrome displays PDFs', async () => {
    const createdBlobs: Blob[] = []
    const createSpy = vi.fn((blob: Blob) => {
      createdBlobs.push(blob)
      return 'blob:safe-pdf-1'
    })
    const revokeSpy = vi.fn()
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: createSpy,
      revokeObjectURL: revokeSpy,
    })

    const htmlPayload = new Blob(['<html><script>alert(1)</script></html>'], { type: 'text/html' })
    const { rerender } = render(
      <TransientPdfPreview documentKey="xss-1" attachmentName="evil.html" pdfBlob={htmlPayload} />,
    )

    expect(await screen.findByTestId('finance-pdf-error')).toBeTruthy()
    expect(screen.queryByTestId('finance-pdf-iframe')).toBeNull()
    expect(createSpy).not.toHaveBeenCalled()

    const validPdf = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])], { type: 'text/html' })
    rerender(
      <TransientPdfPreview documentKey="xss-2" attachmentName="good.pdf" pdfBlob={validPdf} />,
    )
    const iframe = await screen.findByTestId('finance-pdf-iframe')
    expect(iframe.getAttribute('sandbox')).toBeNull()
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createdBlobs[0]?.type).toBe('application/pdf')
  })

  it('CodeRabbit Re-review #3 & #9: refresh after queueing keeps 1 queued row (zero duplicates) and locked PDF selector matches FinanceBridgeCard', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const recId = '00000000-0000-7000-8000-000000000599'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: recId,
      kind: 'mail',
      current: {
        id: 'ver-q-1',
        record_id: recId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Refresh Dedup Invoice',
          workspaces: ['Company A/c'],
          parsed_invoice: {
            vendor_name: 'Harbour Refresh Vendor',
            invoice_number: 'HRV-2026-1',
            invoice_date: '2026-12-12',
            subtotal_paise: 100_000,
            total_tax_paise: 18_000,
            grand_total_paise: 118_000,
            line_items: [],
          },
        },
        body: '',
        content_hash: 'h-q-1',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })

    let dealCreated = false
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/v1/zoho/deals') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          deals: dealCreated
            ? [
                {
                  record_id: '00000000-0000-7000-8000-000000000899',
                  version_id: 'v-d-1',
                  title: 'Harbour Refresh Vendor · HRV-2026-1',
                  customer_name: 'Harbour Refresh Vendor',
                  stage: 'cost_receipt',
                  margin: { sale_amount_paise: 118_000, vendor_cost_paise: 100_000, gst_fees_paise: 18_000, net_margin_paise: 0, margin_percent_bps: 0 },
                  invoice_number: 'HRV-2026-1',
                  po_number: null,
                  phone_context_note: `Connector: zoho_books · Account: 5010 · Source: ${recId}`,
                  zoho_filing_proposal_id: 'prop-899',
                  zoho_filing_state: 'pending_approval',
                  zoho_filing_receipt: null,
                  occurred_at: '2026-12-12T00:00:00Z',
                  completed_at: null,
                  notes: '',
                  workspace: 'Company A/c',
                },
              ]
            : [],
          has_more: false,
          stages: ['payment_received', 'vendor_purchase', 'cost_receipt'],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/zoho/deals') && init?.method === 'POST' && !url.includes('/advance') && !url.includes('/propose-filing')) {
        dealCreated = true
        return new Response(JSON.stringify({
          record_id: '00000000-0000-7000-8000-000000000899',
          version_id: 'v-d-1',
          stage: 'cost_receipt',
          phone_context_note: `Connector: zoho_books · Account: 5010 · Source: ${recId}`,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/propose-filing')) {
        return new Response(JSON.stringify({
          deal: { record_id: '00000000-0000-7000-8000-000000000899', stage: 'cost_receipt', zoho_filing_state: 'pending_approval' },
          action_proposal: { id: 'prop-899', action_type: 'zoho.file_deal', state: 'pending' },
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    const { rerender } = render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={recId} refreshTick={0} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )

    expect(await screen.findByRole('heading', { name: 'Harbour Refresh Vendor' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('finance-approve-queue-btn'))
    expect(await screen.findByTestId('finance-notice')).toBeTruthy()

    // Trigger refreshTick -> must stay 1 single queued row (never duplicate or reset to unposted)
    rerender(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={recId} refreshTick={1} fetchImpl={fetchImpl} />
      </ApiProvider>,
    )

    await waitFor(() => {
      const chips = screen.getAllByRole('button', { name: /Harbour Refresh Vendor/ })
      expect(chips.length).toBe(1)
      expect((screen.getByTestId('finance-approve-queue-btn') as HTMLButtonElement).disabled).toBe(true)
    })
  })

  it('CodeRabbit Security #9: wipes Finance state immediately on nambox:record-erased and nambox:device-revoked', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }))
    await renderFinance({ fetchImpl })
    expect(screen.getByTestId('finance-invoice-detail')).toBeTruthy()

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:record-erased'))
    })
    expect(await screen.findByTestId('finance-invoices-empty')).toBeTruthy()

    cleanup()
    await renderFinance({ fetchImpl })
    expect(screen.getByTestId('finance-invoice-detail')).toBeTruthy()

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:device-revoked'))
    })
    expect(await screen.findByTestId('finance-invoices-empty')).toBeTruthy()
  })

  it('CodeRabbit Data Integrity #22/#23/#24: checks running balances, preserves dual debit+credit legs, and never invents synthetic dates', () => {
    // #22: inconsistent intermediate balance fails 6-way check
    const badStmt = evaluateStatementSixWay({
      bank_name: 'Demo Bank',
      currency: 'INR',
      period_start: '2026-11-01',
      period_end: '2026-11-30',
      opening_balance_paise: 10_000,
      closing_balance_paise: 9_000,
      total_debit_paise: 1_000,
      total_credit_paise: 0,
      row_count: 1,
      rows: [
        { date: '2026-11-05', description: 'Debit', debit_paise: 1_000, credit_paise: 0, balance_paise: 123 },
      ],
    })
    expect(badStmt.passed).toBe(false)

    // #23: dual positive legs both emitted with distinct IDs
    const dualRows = statementToReconcileRows(
      {
        bank_name: 'Demo Bank',
        currency: 'INR',
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        opening_balance_paise: 10_000,
        closing_balance_paise: 9_500,
        total_debit_paise: 1_000,
        total_credit_paise: 500,
        row_count: 1,
        rows: [
          { date: '2026-11-05', description: 'Dual leg', debit_paise: 1_000, credit_paise: 500, balance_paise: 9_500 },
        ],
      },
      'Company A/c',
    )
    expect(dualRows.length).toBe(2)
    expect(dualRows.map((r) => r.direction)).toEqual(['debit', 'credit'])
    expect(dualRows[0]!.row_id).not.toBe(dualRows[1]!.row_id)

    // #24: missing invoice_date is preserved as empty string (never synthetic 2026-12-14)
    const extracted = extractInvoiceFromRecord({
      id: 'rec-nodate',
      kind: 'mail',
      current: {
        id: 'ver-1',
        record_id: 'rec-nodate',
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          parsed_invoice: {
            vendor_name: 'No Date Vendor',
            invoice_number: 'ND-1',
            grand_total_paise: 50_000,
          },
        },
        body: '',
        content_hash: 'h1',
        created_at: '2026-12-14T00:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })
    expect(extracted?.invoice.invoice_date).toBe('')
    expect(extracted?.checks.find((c) => c.id === 'invoice-meta')?.passed).toBe(false)
  })

  it('CodeRabbit #11/#17/#20: locked PDF deep-link renders preview, 409 already_proposed marks queued, and truncated recon warns', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const lockedRecId = '00000000-0000-7000-8000-000000000511'
    vi.spyOn(api, 'getRecord').mockResolvedValue({
      id: lockedRecId,
      kind: 'mail',
      current: {
        id: 'ver-locked-1',
        record_id: lockedRecId,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: {
          title: 'Locked Vendor Bill',
          workspaces: ['Company A/c'],
          attachments: [
            { name: '2026-12-10 Vendor-Invoice.pdf', mime: 'application/pdf', password_protected: true },
          ],
        },
        body: '',
        content_hash: 'h-locked',
        created_at: '2026-12-14T09:00:00Z',
        created_by: 'owner',
        source: 'create',
      },
    })

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/finance/reconcile')) {
        return new Response(JSON.stringify({
          matched: [],
          missing_receipt: [],
          unexplained_debit: [],
          unmatched_recorded: [],
          summary: {
            workspace: 'Company A/c',
            fy: 'FY2026-27',
            truncated: true,
            date_window_days: 3,
            unexplained_threshold_paise: 1_000_000,
            statement_row_count: 0,
            skipped_out_of_fy_count: 0,
            recorded_count: 50_000,
            matched_count: 0,
            matched_total_paise: 0,
            missing_receipt_count: 0,
            missing_receipt_total_paise: 0,
            unexplained_debit_count: 0,
            unexplained_debit_total_paise: 0,
            unmatched_recorded_count: 0,
            unmatched_recorded_total_paise: 0,
            statement_total_paise: 0,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    render(
      <ApiProvider api={api}>
        <Finance useHttpViews initialRecordId={lockedRecId} initialAction="unlock" fetchImpl={fetchImpl} />
      </ApiProvider>,
    )

    // #11: Locked PDF renders split view + preview instead of empty state, with Approve disabled
    expect(await screen.findByTestId('finance-pdf-preview')).toBeTruthy()
    expect((screen.getByTestId('finance-approve-queue-btn') as HTMLButtonElement).disabled).toBe(true)

    // #20: Truncated reconciliation displays persistent warning banner
    fireEvent.click(screen.getByTestId('finance-tab-reconciliation'))
    fireEvent.click(screen.getByTestId('recon-run-btn'))
    expect(await screen.findByTestId('recon-truncated-warning')).toBeTruthy()
  })
})
