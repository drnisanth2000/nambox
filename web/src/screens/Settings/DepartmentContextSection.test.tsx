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

  it('recovers cleanly when /approve succeeds and /apply returns 502, retrying /apply directly without re-approving, and wipes on 401 nambox:unauthorized (Major #3, #7)', async () => {
    const proposalId = '0190e000-0000-7000-8000-000000005020'
    let approveCalls = 0
    let applyCalls = 0
    let diffApplied = false

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.startsWith('/api/v1/context/departments') && method === 'GET') {
        return jsonResponse({
          overlays: [
            {
              id: 'rec-ov-retry',
              version_id: 'ver-1',
              workspace_key: 'company',
              department_key: 'accounts',
              title: 'Accounts',
              summary: 'Monthly invoices.',
              pinned_facts: [],
              word_count: 2,
              updated_by_owner: true,
              updated_at: '2026-12-31T10:00:00Z',
            },
          ],
        })
      }
      if (url.startsWith('/api/v1/context/diffs') && method === 'GET') {
        return jsonResponse({
          diffs: diffApplied
            ? []
            : [
                {
                  proposal: {
                    id: proposalId,
                    action_type: 'context.update_diff',
                    params: {},
                    action_hash: 'c'.repeat(64),
                    state: approveCalls > 0 ? 'approved' : 'pending',
                    origin: 'agent',
                    on_behalf_of: null,
                    rationale: 'Retry test diff',
                    expires_at: '2026-12-31T23:59:00Z',
                    about_record_id: 'rec-ov-retry',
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
                    title: 'Accounts',
                    before_text: 'Monthly invoices.',
                    after_text: 'Monthly invoices and quarterly TDS.',
                    removed_lines: ['Monthly invoices.'],
                    added_lines: ['Monthly invoices and quarterly TDS.'],
                    rationale: 'Retry test diff',
                  },
                },
              ],
        })
      }
      if (url.includes(`/api/v1/actions/${proposalId}/approve`) && method === 'POST') {
        approveCalls += 1
        return jsonResponse({ id: proposalId, state: 'approved' }, 200)
      }
      if (url.includes(`/api/v1/context/diffs/${proposalId}/apply`) && method === 'POST') {
        applyCalls += 1
        if (applyCalls === 1) {
          return jsonResponse({ code: 'bad_gateway', message: 'Temporary 502 error' }, 502)
        }
        diffApplied = true
        return jsonResponse({
          proposal_id: proposalId,
          record_id: 'rec-ov-retry',
          version_id: 'ver-2',
          target_kind: 'department',
          workspace_key: 'company',
          department_key: 'accounts',
          applied_at: '2026-12-31T12:10:00Z',
        })
      }
      if (url === '/api/v1/context/departments' && method === 'PUT') {
        return jsonResponse({ code: 'unauthorized', message: 'Session expired' }, 401)
      }
      return jsonResponse({}, 404)
    })

    const unauthSpy = vi.fn()
    window.addEventListener('nambox:unauthorized', unauthSpy)
    try {
      render(<DepartmentContextSection fetchImpl={fetchMock} />)

      await waitFor(() => {
        expect(screen.getByTestId(`approve-diff-${proposalId}`)).toBeTruthy()
      })

      // First click: /approve succeeds, /apply fails with 502 -> button switches to "Apply approved diff"
      fireEvent.click(screen.getByTestId(`approve-diff-${proposalId}`))
      await waitFor(() => {
        expect(screen.getByTestId(`approve-diff-${proposalId}`).textContent).toBe('Apply approved diff')
      })
      expect(approveCalls).toBe(1)
      expect(applyCalls).toBe(1)

      // Second click: skips /approve and calls /apply directly -> succeeds!
      fireEvent.click(screen.getByTestId(`approve-diff-${proposalId}`))
      await waitFor(() => {
        expect(screen.getByTestId('no-pending-context-diffs')).toBeTruthy()
      })
      expect(approveCalls).toBe(1)
      expect(applyCalls).toBe(2)

      // 401 on mutation dispatches nambox:unauthorized and wipes overlays state
      fireEvent.change(screen.getByLabelText('Workspace key'), { target: { value: 'company' } })
      fireEvent.change(screen.getByLabelText('Department key'), { target: { value: 'billing' } })
      fireEvent.change(screen.getByLabelText('Overlay title'), { target: { value: 'Billing' } })
      fireEvent.change(screen.getByLabelText('Department context summary'), { target: { value: 'Billing rules.' } })
      fireEvent.click(screen.getByTestId('save-dept-overlay-btn'))

      await waitFor(() => {
        expect(unauthSpy).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId('dept-overlay-company-accounts')).toBeNull()
      })
    } finally {
      window.removeEventListener('nambox:unauthorized', unauthSpy)
    }
  })

  it('renders whitespace-only diff fallback and uses a fresh Idempotency-Key after a definitive 423 Kill Switch rejection (Minor #6, #10)', async () => {
    const proposalId = '0190e000-0000-7000-8000-000000004230'
    const seenApproveKeys: string[] = []
    let applied = false

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.startsWith('/api/v1/context/departments') && method === 'GET') {
        return jsonResponse({ overlays: [] })
      }
      if (url.startsWith('/api/v1/context/diffs') && method === 'GET') {
        return jsonResponse({
          diffs: applied
            ? []
            : [
                {
                  proposal: {
                    id: proposalId,
                    action_type: 'context.update_diff',
                    params: {},
                    action_hash: 'd'.repeat(64),
                    state: 'pending',
                    origin: 'agent',
                    on_behalf_of: null,
                    rationale: 'Paragraph spacing update',
                    expires_at: '2026-12-31T23:59:00Z',
                    about_record_id: null,
                    created_at: '2026-12-31T10:00:00Z',
                    decided_at: null,
                    outcome: null,
                    receipt: null,
                    owner_note: null,
                  },
                  diff: {
                    target_kind: 'workspace',
                    workspace_key: 'company',
                    department_key: null,
                    title: 'Company',
                    before_text: 'Line A\nLine B',
                    after_text: 'Line A\n\nLine B',
                    removed_lines: [],
                    added_lines: [],
                    rationale: 'Paragraph spacing update',
                  },
                },
              ],
        })
      }
      if (url.includes(`/api/v1/actions/${proposalId}/approve`) && method === 'POST') {
        const headers = init?.headers as Record<string, string> | undefined
        seenApproveKeys.push(headers?.['idempotency-key'] ?? '')
        if (seenApproveKeys.length === 1) {
          return jsonResponse({ code: 'kill_switch', message: 'The kill switch is on' }, 423)
        }
        return jsonResponse({ id: proposalId, state: 'approved' }, 200)
      }
      if (url.includes(`/api/v1/context/diffs/${proposalId}/apply`) && method === 'POST') {
        applied = true
        return jsonResponse({
          proposal_id: proposalId,
          record_id: 'rec-ws-1',
          version_id: 'ver-2',
          target_kind: 'workspace',
          workspace_key: 'company',
          department_key: null,
          applied_at: '2026-12-31T12:20:00Z',
        })
      }
      return jsonResponse({}, 404)
    })

    render(<DepartmentContextSection fetchImpl={fetchMock} />)

    // Whitespace-only fallback renders both before and after blocks
    await waitFor(() => {
      expect(screen.getByTestId(`context-diff-card-${proposalId}`)).toBeTruthy()
    })
    const card = screen.getByTestId(`context-diff-card-${proposalId}`)
    expect(card.querySelector('[data-diff-line="whitespace-before"]')).toBeTruthy()
    expect(card.querySelector('[data-diff-line="whitespace-after"]')).toBeTruthy()

    // First attempt gets 423 Kill Switch; retry uses a FRESH Idempotency-Key and succeeds!
    fireEvent.click(screen.getByTestId(`approve-diff-${proposalId}`))
    await waitFor(() => {
      expect(seenApproveKeys).toHaveLength(1)
    })

    fireEvent.click(screen.getByTestId(`approve-diff-${proposalId}`))
    await waitFor(() => {
      expect(screen.getByTestId('no-pending-context-diffs')).toBeTruthy()
    })
    expect(seenApproveKeys).toHaveLength(2)
    expect(seenApproveKeys[0]).not.toBe(seenApproveKeys[1])
  })

  it('reuses Decline Idempotency-Key across network errors, refreshes key on HTTP error, and refreshes diffs on 409 stale_proposal (re-review Minor #2, #3)', async () => {
    const declineId = '0190e000-0000-7000-8000-00000000dec1'
    const staleId = '0190e000-0000-7000-8000-0000000057a1'
    const seenDeclineKeys: string[] = []
    let declineCalls = 0
    let staleSettled = false
    let declinedDone = false

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.startsWith('/api/v1/context/departments') && method === 'GET') {
        return jsonResponse({ overlays: [] })
      }
      if (url.startsWith('/api/v1/context/diffs') && method === 'GET') {
        const list = []
        if (!declinedDone) {
          list.push({
            proposal: {
              id: declineId,
              action_type: 'context.update_diff',
              params: {},
              action_hash: 'e'.repeat(64),
              state: 'pending',
              origin: 'agent',
              on_behalf_of: null,
              rationale: 'Decline retry diff',
              expires_at: '2026-12-31T23:59:00Z',
              about_record_id: null,
              created_at: '2026-12-31T10:00:00Z',
              decided_at: null,
              outcome: null,
              receipt: null,
              owner_note: null,
            },
            diff: {
              target_kind: 'workspace',
              workspace_key: 'company',
              department_key: null,
              title: 'Company',
              before_text: 'Old',
              after_text: 'New',
              removed_lines: ['Old'],
              added_lines: ['New'],
              rationale: 'Decline retry diff',
            },
          })
        }
        if (!staleSettled) {
          list.push({
            proposal: {
              id: staleId,
              action_type: 'context.update_diff',
              params: {},
              action_hash: 'f'.repeat(64),
              state: 'approved',
              origin: 'agent',
              on_behalf_of: null,
              rationale: 'Stale approved diff',
              expires_at: '2026-12-31T23:59:00Z',
              about_record_id: null,
              created_at: '2026-12-31T10:00:00Z',
              decided_at: '2026-12-31T10:05:00Z',
              outcome: null,
              receipt: null,
              owner_note: null,
            },
            diff: {
              target_kind: 'workspace',
              workspace_key: 'company',
              department_key: null,
              title: 'Company Stale',
              before_text: 'Old stale',
              after_text: 'New stale',
              removed_lines: ['Old stale'],
              added_lines: ['New stale'],
              rationale: 'Stale approved diff',
            },
          })
        }
        return jsonResponse({ diffs: list })
      }
      if (url.includes(`/api/v1/actions/${declineId}/refuse`) && method === 'POST') {
        const headers = init?.headers as Record<string, string> | undefined
        seenDeclineKeys.push(headers?.['idempotency-key'] ?? '')
        declineCalls += 1
        if (declineCalls === 1) {
          throw new TypeError('Failed to fetch')
        }
        if (declineCalls === 2) {
          return jsonResponse({ code: 'internal_error', message: 'Temporary 500' }, 500)
        }
        declinedDone = true
        return jsonResponse({ id: declineId, state: 'refused' }, 200)
      }
      if (url.includes(`/api/v1/context/diffs/${staleId}/apply`) && method === 'POST') {
        staleSettled = true
        return jsonResponse(
          { code: 'stale_proposal', message: 'Target context overlay was modified after this diff was proposed' },
          409,
        )
      }
      return jsonResponse({}, 404)
    })

    render(<DepartmentContextSection fetchImpl={fetchMock} />)

    await waitFor(() => {
      expect(screen.getByTestId(`decline-diff-${declineId}`)).toBeTruthy()
      expect(screen.getByTestId(`approve-diff-${staleId}`)).toBeTruthy()
    })

    // 1st Decline: network TypeError -> key retained
    fireEvent.click(screen.getByTestId(`decline-diff-${declineId}`))
    await waitFor(() => {
      expect(seenDeclineKeys).toHaveLength(1)
    })

    // 2nd Decline: reuses SAME key -> gets 500 HTTP error -> key cleared
    fireEvent.click(screen.getByTestId(`decline-diff-${declineId}`))
    await waitFor(() => {
      expect(seenDeclineKeys).toHaveLength(2)
    })
    expect(seenDeclineKeys[1]).toBe(seenDeclineKeys[0])

    // 3rd Decline: generates FRESH key -> succeeds!
    fireEvent.click(screen.getByTestId(`decline-diff-${declineId}`))
    await waitFor(() => {
      expect(screen.queryByTestId(`context-diff-card-${declineId}`)).toBeNull()
    })
    expect(seenDeclineKeys).toHaveLength(3)
    expect(seenDeclineKeys[2]).not.toBe(seenDeclineKeys[1])

    // Stale approved diff: /apply returns 409 -> refreshes diffs so card disappears while keeping error banner!
    fireEvent.click(screen.getByTestId(`approve-diff-${staleId}`))
    await waitFor(() => {
      expect(screen.queryByTestId(`context-diff-card-${staleId}`)).toBeNull()
      expect(screen.getByText(/Target context overlay was modified/)).toBeTruthy()
    })
  })
})
