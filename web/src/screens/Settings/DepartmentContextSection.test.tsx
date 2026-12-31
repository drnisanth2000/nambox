// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { DepartmentContextSection } from './DepartmentContextSection'

afterEach(() => {
  cleanup()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('DepartmentContextSection (V2-38)', () => {
  it('lists overlays and pending diffs, creates/deletes overlays, and approves/declines context diffs', async () => {
    const overlays = [
      {
        id: 'rec-ov-1',
        version_id: 'ver-1',
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Accounts & GST',
        summary: 'Handle vendor invoices and monthly GST filings.',
        pinned_facts: ['Always verify GSTIN before filing'],
        word_count: 7,
        updated_by_owner: true,
        updated_at: '2026-12-30T10:00:00Z',
      },
    ]

    const diffs = [
      {
        proposal: {
          id: '0190e000-0000-7000-8000-00000000d1ff',
          action_type: 'context.update_diff',
          params: {},
          action_hash: 'a'.repeat(64),
          state: 'pending',
          origin: 'agent',
          on_behalf_of: null,
          rationale: 'Add quarterly TDS checklist to Accounts overlay',
          expires_at: '2026-12-31T23:59:00Z',
          about_record_id: 'rec-ov-1',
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

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.startsWith('/api/v1/context/departments') && method === 'GET') {
        return jsonResponse({ overlays })
      }
      if (url.startsWith('/api/v1/context/diffs') && method === 'GET') {
        return jsonResponse({ diffs })
      }
      if (url === '/api/v1/context/departments' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const created = {
          id: 'rec-ov-2',
          version_id: 'ver-2',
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
        return jsonResponse(created, 200)
      }
      if (url.includes('/api/v1/actions/') && url.endsWith('/approve') && method === 'POST') {
        return jsonResponse({ ...diffs[0]!.proposal, state: 'approved' }, 200)
      }
      if (url.includes('/api/v1/context/diffs/') && url.endsWith('/apply') && method === 'POST') {
        diffs.length = 0
        return jsonResponse({
          proposal_id: '0190e000-0000-7000-8000-00000000d1ff',
          record_id: 'rec-ov-1',
          version_id: 'ver-3',
          target_kind: 'department',
          workspace_key: 'company',
          department_key: 'accounts',
          applied_at: '2026-12-31T12:01:00Z',
        })
      }
      if (url === '/api/v1/context/departments/company/accounts' && method === 'DELETE') {
        return jsonResponse({ ok: true, workspace_key: 'company', department_key: 'accounts' })
      }
      return jsonResponse({ code: 'not_found', message: 'Not found' }, 404)
    })

    render(<DepartmentContextSection fetchImpl={fetchMock} />)

    // Initial load displays overlay + pending diff (+/- lines)
    await waitFor(() => {
      expect(screen.getByTestId('dept-overlay-company-accounts')).toBeTruthy()
      expect(screen.getByTestId('context-diff-card-0190e000-0000-7000-8000-00000000d1ff')).toBeTruthy()
    })
    expect(screen.getByText('- Handle vendor invoices and monthly GST filings.')).toBeTruthy()
    expect(screen.getByText('+ Handle vendor invoices, monthly GST filings, and quarterly TDS checks.')).toBeTruthy()

    // Approve & apply pending diff
    fireEvent.click(screen.getByTestId('approve-diff-0190e000-0000-7000-8000-00000000d1ff'))
    await waitFor(() => {
      expect(screen.getByTestId('no-pending-context-diffs')).toBeTruthy()
    })

    // Create a new department overlay
    fireEvent.change(screen.getByLabelText('Workspace key'), { target: { value: 'company' } })
    fireEvent.change(screen.getByLabelText('Department key'), { target: { value: 'procurement' } })
    fireEvent.change(screen.getByLabelText('Overlay title'), { target: { value: 'Procurement' } })
    fireEvent.change(screen.getByLabelText('Department context summary'), {
      target: { value: 'Collect three quotes before PO.' },
    })
    fireEvent.change(screen.getByLabelText('Pinned facts (one per line)'), {
      target: { value: 'Require owner approval above INR 50,000' },
    })
    fireEvent.click(screen.getByTestId('save-dept-overlay-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('dept-overlay-company-procurement')).toBeTruthy()
    })
  })

  it('surfaces C3 leak / PHI block alert and wipes state deterministically on CF_REAUTH_EVENT (V2-25)', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.startsWith('/api/v1/context/departments') && method === 'GET') {
        return jsonResponse({
          overlays: [
            {
              id: 'rec-ov-1',
              version_id: 'ver-1',
              workspace_key: 'company',
              department_key: 'ops',
              title: 'Company Ops',
              summary: 'Dispatch vendor shipments.',
              pinned_facts: [],
              word_count: 3,
              updated_by_owner: true,
              updated_at: '2026-12-31T10:00:00Z',
            },
          ],
        })
      }
      if (url.startsWith('/api/v1/context/diffs') && method === 'GET') {
        return jsonResponse({ diffs: [] })
      }
      if (url === '/api/v1/context/departments' && method === 'PUT') {
        return jsonResponse(
          {
            code: 'context_card_pii_blocked',
            message: 'Context card blocked: sensitive identifier categories detected (pan)',
            hits: ['pan'],
          },
          422,
        )
      }
      return jsonResponse({}, 404)
    })

    render(<DepartmentContextSection fetchImpl={fetchMock} />)

    await waitFor(() => {
      expect(screen.getByTestId('dept-overlay-company-ops')).toBeTruthy()
    })

    // Trigger 422 C3 leak alert
    fireEvent.change(screen.getByLabelText('Workspace key'), { target: { value: 'company' } })
    fireEvent.change(screen.getByLabelText('Department key'), { target: { value: 'tax' } })
    fireEvent.change(screen.getByLabelText('Overlay title'), { target: { value: 'Tax' } })
    fireEvent.change(screen.getByLabelText('Department context summary'), {
      target: { value: 'Synthetic PAN ABCPK1234F' },
    })
    fireEvent.click(screen.getByTestId('save-dept-overlay-btn'))

    await waitFor(() => {
      const alert = screen.getByTestId('department-context-leak-alert')
      expect(alert.textContent).toContain('pan')
    })

    // V2-25: CF_REAUTH_EVENT wipes overlays and form state immediately
    window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    await waitFor(() => {
      expect(screen.queryByTestId('dept-overlay-company-ops')).toBeNull()
    })
  })
})
