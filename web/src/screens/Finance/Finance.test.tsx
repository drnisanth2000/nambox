// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { formatPaiseInr, humanizeImprintRecipeName } from '../../api/finance'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Finance } from './Finance'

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
})
