// @vitest-environment jsdom
// GB9 MyBox tests: LifeMap | Everything | Notes tabs, live KPI cards, Personal UPI Needs-a-Note
// queue wired to /api/v1/workflows/upi/note, inline canonical note edit, vanish-to-History lifecycle,
// and error + retry separation.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { createHttpViewsApi, type ViewsApi } from '../../api/views'
import { ApiProvider } from '../../app/ApiContext'
import { MyBox } from './MyBox'

const FIXED_NOW = new Date('2026-12-23T12:00:00Z')

async function seedLifeMapRecords(api: StandInApi) {
  async function createOne(key: string, set: Record<string, unknown>): Promise<string> {
    const prop = await api.createProposal(
      {
        origin: 'rule',
        rationale: `Seed synthetic LifeMap record (${key})`,
        items: [{ record_id: null, kind: 'mail', base_version_id: null, set }],
      },
      `gb9-seed-prop-${key}`,
    )
    const [ver] = await api.approveProposal(
      prop.id,
      [prop.items[0]!.content_hash],
      `gb9-seed-approve-${key}`,
    )
    return ver!.record_id
  }

  const upiId = await createOne('upi', {
    title: 'Snack Corner · ₹250',
    record_kind: 'upi_transaction',
    workspaces: ['Personal'],
    tags: ['money', 'upi'],
  })
  const loopId = await createOne('loop', {
    title: 'Coastal Utility Bill Follow-up',
    record_kind: 'open_loop',
    workspaces: ['Clinic'],
    tags: ['open_loop'],
    waiting_on: 'Waiting for Receipt',
    due_at: '2026-12-20T09:00:00Z',
    kept_summary: 'Initial loop note',
  })
  const subId = await createOne('sub', {
    title: 'Cloud Storage Pro',
    record_kind: 'subscription',
    workspaces: ['Clinic'],
    tags: ['subscription'],
    due_at: '2027-01-05T09:00:00Z',
  })
  const dealId = await createOne('deal', {
    title: 'Diagnostic Analyzer Deal',
    record_kind: 'deal',
    workspaces: ['Clinic'],
    tags: ['deal'],
    kept_summary: 'Quote review in progress',
  })
  return { upiId, loopId, subId, dealId }
}

afterEach(cleanup)

describe('MyBox (GB9)', () => {
  it('renders live LifeMap KPI cards, Needs-a-Note UPI queue, and switches cleanly between LifeMap, Everything, and Notes tabs', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)
    const saveUpiSpy = vi.fn().mockResolvedValue({
      record_id: ids.upiId,
      workspace: 'Personal',
      canonical_fields: { upi_note: 'Evening tea', upi_category: 'Food & Dining' },
    })

    render(
      <ApiProvider api={api}>
        <MyBox
          now={() => FIXED_NOW}
          workspaces={[
            { key: 'Clinic', label: 'Clinic' },
            { key: 'Personal', label: 'Personal' },
          ]}
          onSaveUpiNote={saveUpiSpy}
        />
      </ApiProvider>,
    )

    expect(await screen.findByTestId('lifemap-kpi-money')).toBeTruthy()
    expect(screen.getByTestId('lifemap-kpi-open-loops').textContent).toContain('1 overdue')
    expect(screen.getByTestId('lifemap-kpi-deals').textContent).toContain('1')

    // Needs-a-Note Personal UPI prompt is rendered and wired cleanly
    const upiSection = await screen.findByTestId('lifemap-upi-needs-note')
    const noteInput = within(upiSection).getByTestId('upi-note-input')
    fireEvent.change(noteInput, { target: { value: 'Evening tea' } })
    fireEvent.click(within(upiSection).getByRole('button', { name: 'Save Note' }))
    await waitFor(() => expect(saveUpiSpy).toHaveBeenCalledTimes(1))
    expect(saveUpiSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        record_id: ids.upiId,
        workspace: 'Personal',
        note: 'Evening tea',
      }),
    )

    // Switch to Everything and Notes tabs
    const tablist = screen.getByRole('tablist', { name: 'MyBox tabs' })
    fireEvent.click(within(tablist).getByRole('tab', { name: /Everything/ }))
    expect(await screen.findByTestId(`mybox-record-${ids.loopId}`)).toBeTruthy()

    fireEvent.click(within(tablist).getByRole('tab', { name: /Notes/ }))
    expect(await screen.findByTestId(`mybox-record-${ids.loopId}`)).toBeTruthy()
  })

  it('completing an open loop writes a new immutable version, vanishes it from active LifeMap, and makes it searchable in History', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)

    render(
      <ApiProvider api={api}>
        <MyBox now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    const loopRow = await screen.findByTestId(`lifemap-item-${ids.loopId}`)
    fireEvent.click(within(loopRow).getByRole('button', { name: 'Mark Complete' }))

    await waitFor(() => {
      expect(screen.queryByTestId(`lifemap-item-${ids.loopId}`)).toBeNull()
    })

    // Immediately searchable in Completed History
    const historySection = screen.getByTestId('lifemap-history-section')
    const searchInput = within(historySection).getByRole('searchbox', { name: 'Search completed history' })
    fireEvent.change(searchInput, { target: { value: 'Coastal' } })
    expect(await within(historySection).findByTestId(`history-item-${ids.loopId}`)).toBeTruthy()

    // Canonical record has an immutable v2 version with completed_at set
    const updated = await api.getRecord(ids.loopId)
    expect(updated.current.seq).toBe(2)
    expect(updated.current.fields.completed_at).toBe(FIXED_NOW.toISOString())
    expect(updated.current.fields.waiting_on).toBeUndefined()
  })

  it('separates network errors with Retry from empty state and dispatches nambox:unauthorized on 401', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const failingViews: ViewsApi = {
      getLifeMap: vi.fn().mockRejectedValue(new Error('Views offline')),
      getLifeMapHistory: vi.fn().mockResolvedValue({ workspace: null, q: null, total_count: 0, items: [], next_cursor: null }),
      getOutbox: vi.fn(),
    }

    render(
      <ApiProvider api={api}>
        <MyBox viewsApi={failingViews} now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    const alert = await screen.findByTestId('lifemap-error')
    expect(alert.textContent).toContain('Views offline')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(failingViews.getLifeMap).toHaveBeenCalledTimes(2))

    // Verify createHttpViewsApi dispatches nambox:unauthorized on 401
    const unauthSpy = vi.fn()
    window.addEventListener('nambox:unauthorized', unauthSpy)
    try {
      const httpViews = createHttpViewsApi({
        fetch: vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ code: 'unauthenticated', message: 'Sign in' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        ) as unknown as typeof fetch,
      })
      await expect(httpViews.getLifeMap()).rejects.toThrow('Sign in')
      expect(unauthSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('nambox:unauthorized', unauthSpy)
    }
  })
})
