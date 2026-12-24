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
    // #8: KPI cards must show 'Unavailable' (not 'Loading…') when load fails.
    expect(screen.getByTestId('lifemap-kpi-money').textContent).toContain('Unavailable')
    expect(screen.getByTestId('lifemap-kpi-money').textContent).not.toContain('Loading')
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

  it('masks sensitivity=phi records without fields.held in Everything and prevents search matching (#3)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const origQuery = api.queryRecords.bind(api)
    api.queryRecords = async (q) => {
      const page = await origQuery(q)
      if (q.kinds?.includes('mail') && !q.cursor) {
        return {
          ...page,
          rows: [
            {
              id: 'phi-no-held-1',
              kind: 'mail',
              current: {
                id: 'phi-no-held-1-v1',
                record_id: 'phi-no-held-1',
                seq: 1,
                parent_version_id: null,
                fields: {
                  title: 'SECRET-PHI-TITLE-DO-NOT-SHOW',
                  kept_summary: 'SECRET-PHI-SUMMARY-DO-NOT-SHOW',
                  sensitivity: 'phi',
                },
                body: 'SECRET-PHI-BODY-DO-NOT-SHOW',
                trashed: false,
                content_hash: 'h-phi-1',
                created_at: FIXED_NOW.toISOString(),
                created_by: 'system',
                source: 'create',
              },
            },
            ...page.rows,
          ],
        }
      }
      return page
    }

    render(
      <ApiProvider api={api}>
        <MyBox now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    const tablist = await screen.findByRole('tablist', { name: 'MyBox tabs' })
    fireEvent.click(within(tablist).getByRole('tab', { name: /Everything/ }))

    const phiRow = await screen.findByTestId('mybox-record-phi-no-held-1')
    expect(phiRow.textContent).toContain('Held: possible patient mail')
    expect(phiRow.textContent).not.toContain('SECRET-PHI-TITLE')
    expect(phiRow.textContent).not.toContain('SECRET-PHI-SUMMARY')
    expect(phiRow.textContent).not.toContain('SECRET-PHI-BODY')

    // Searching by the raw PHI title must NOT match the masked record.
    const filterInput = screen.getByRole('searchbox', { name: 'Filter all records' })
    fireEvent.change(filterInput, { target: { value: 'SECRET-PHI-TITLE' } })
    expect(screen.queryByTestId('mybox-record-phi-no-held-1')).toBeNull()
  })

  it('ignores stale out-of-order workspace responses in LifeMap (#4)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })

    let resolveFirst!: (val: Awaited<ReturnType<ViewsApi['getLifeMap']>>) => void
    let callCount = 0
    const makeResponse = (workspace: string | null, dealCount: number): Awaited<ReturnType<ViewsApi['getLifeMap']>> => ({
      generated_at: FIXED_NOW.toISOString(),
      workspace,
      money: {
        kpi: { total_count: 0, total_amount_inr: 0, needs_note_count: 0 },
        items: [],
        needs_note_items: [],
        needs_note_next_cursor: null,
        next_cursor: null,
      },
      subscriptions: { kpi: { active_count: 0, upcoming_renewals_count: 0, monthly_total_inr: 0 }, items: [], next_cursor: null },
      open_loops: { kpi: { open_count: 0, overdue_count: 0 }, items: [], next_cursor: null },
      deals: { kpi: { active_count: dealCount, total_value_inr: dealCount * 1000 }, items: [], next_cursor: null },
    })

    const racingViews: ViewsApi = {
      getLifeMap: vi.fn<ViewsApi['getLifeMap']>((params) => {
        callCount += 1
        if (callCount === 1) {
          return new Promise((res) => {
            resolveFirst = res
          })
        }
        return Promise.resolve(makeResponse(params?.workspace ?? null, 7))
      }),
      getLifeMapHistory: vi.fn().mockResolvedValue({ workspace: null, q: null, total_count: 0, items: [], next_cursor: null }),
      getOutbox: vi.fn(),
    }

    render(
      <ApiProvider api={api}>
        <MyBox
          viewsApi={racingViews}
          now={() => FIXED_NOW}
          workspaces={[{ key: 'Clinic', label: 'Clinic' }]}
        />
      </ApiProvider>,
    )

    // Switch workspace while the initial request is still pending.
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by workspace' }), { target: { value: 'Clinic' } })
    await waitFor(() => {
      expect(screen.getByTestId('lifemap-kpi-deals').textContent).toContain('7')
    })

    // Now resolve the older request with stale data (99) — must be ignored.
    resolveFirst(makeResponse(null, 99))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByTestId('lifemap-kpi-deals').textContent).toContain('7')
    expect(screen.getByTestId('lifemap-kpi-deals').textContent).not.toContain('99')
  })

  it('never prefills raw mail body into Edit Note input (#09) and clears mounted state on nambox:record-erased (#19)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)

    render(
      <ApiProvider api={api}>
        <MyBox now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    // Subscription has no kept_summary (only title/due_at): clicking Edit Note must start empty.
    const subRows = await screen.findAllByTestId(`lifemap-item-${ids.subId}`)
    const subRow = subRows[0]!
    fireEvent.click(within(subRow).getByRole('button', { name: 'Edit Note' }))
    const editInput = within(subRow).getByRole('textbox', { name: /Edit note for Cloud Storage Pro/ }) as HTMLInputElement
    expect(editInput.value).toBe('')

    // Dispatching nambox:record-erased wipes mounted state (editingId cleared & fresh reload triggered).
    window.dispatchEvent(new CustomEvent('nambox:record-erased'))
    await waitFor(() => {
      expect(screen.queryByRole('textbox', { name: /Edit note for Cloud Storage Pro/ })).toBeNull()
    })
  })

  it('formats all LifeMap, History, and Everything dates in local 12-hour AM/PM time with zero raw UTC and renders category accents (#16)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)

    render(
      <ApiProvider api={api}>
        <MyBox now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    // KPI cards have distinct category accent classes and clean titles
    const moneyKpi = await screen.findByTestId('lifemap-kpi-money')
    const subsKpi = screen.getByTestId('lifemap-kpi-subscriptions')
    const loopsKpi = screen.getByTestId('lifemap-kpi-open-loops')
    const dealsKpi = screen.getByTestId('lifemap-kpi-deals')
    expect(moneyKpi.className).toMatch(/accentMoney/)
    expect(subsKpi.className).toMatch(/accentSubscriptions/)
    expect(loopsKpi.className).toMatch(/accentOpenLoops/)
    expect(dealsKpi.className).toMatch(/accentDeals/)

    const formatExpected = (iso: string, includeYear = false) =>
      new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        ...(includeYear ? { year: 'numeric' } : {}),
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(iso))

    // Active LifeMap due_at uses local 12h AM/PM time (no raw ISO date or UTC)
    const loopRow = await screen.findByTestId(`lifemap-item-${ids.loopId}`)
    expect(loopRow.textContent).toContain(`Due ${formatExpected('2026-12-20T09:00:00Z', false)}`)
    expect(loopRow.textContent).not.toContain('2026-12-20')
    expect(loopRow.textContent).not.toContain('UTC')

    // Cross-year due_at (2027 vs FIXED_NOW 2026) retains the year so dates stay unambiguous
    const subRows = await screen.findAllByTestId(`lifemap-item-${ids.subId}`)
    expect(subRows[0]!.textContent).toContain('2027')
    expect(subRows[0]!.textContent).toContain(`Due ${formatExpected('2027-01-05T09:00:00Z', true)}`)

    // Complete item and verify Completed History timestamp is also local 12h AM/PM
    fireEvent.click(within(loopRow).getByRole('button', { name: 'Mark Complete' }))
    const historySection = screen.getByTestId('lifemap-history-section')
    const historyItem = await within(historySection).findByTestId(`history-item-${ids.loopId}`)
    expect(historyItem.textContent).toContain(`Completed ${formatExpected(FIXED_NOW.toISOString(), false)}`)
    expect(historyItem.textContent).not.toContain('2026-12-23')
    expect(historyItem.textContent).not.toContain('UTC')

    // Everything tab renders humanized record_kind labels (Open Loop, UPI, Subscription, Deal) and local 12h AM/PM timestamps
    const tablist = screen.getByRole('tablist', { name: 'MyBox tabs' })
    fireEvent.click(within(tablist).getByRole('tab', { name: /Everything/ }))
    const everythingLoopRow = await screen.findByTestId(`mybox-record-${ids.loopId}`)
    expect(everythingLoopRow.textContent).toContain('Open Loop')
    expect(everythingLoopRow.textContent).toContain(formatExpected(FIXED_NOW.toISOString(), false))
    expect(everythingLoopRow.textContent).not.toContain('UTC')

    const everythingUpiRow = screen.getByTestId(`mybox-record-${ids.upiId}`)
    expect(everythingUpiRow.textContent).toContain('UPI')
    const everythingSubRow = screen.getByTestId(`mybox-record-${ids.subId}`)
    expect(everythingSubRow.textContent).toContain('Subscription')
    const everythingDealRow = screen.getByTestId(`mybox-record-${ids.dealId}`)
    expect(everythingDealRow.textContent).toContain('Deal')
  })

  it('opens RecordActionPanel when clicking LifeMap or Everything rows while keeping Edit Note working and consuming var(--pill-*)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)

    render(
      <ApiProvider api={api}>
        <MyBox
          now={() => FIXED_NOW}
          workspaces={[
            { key: 'Clinic', label: 'Clinic' },
            { key: 'Personal', label: 'Personal' },
          ]}
        />
      </ApiProvider>,
    )

    // Clicking a LifeMap card opens RecordActionPanel and workspace pill consumes --pill-ws-clinic-bg
    const loopRow = await screen.findByTestId(`lifemap-item-${ids.loopId}`)
    const wsBadge = within(loopRow).getByText('Clinic')
    expect(wsBadge.getAttribute('style') ?? '').toContain('--pill-ws-clinic-bg')

    // Minor #6: Row title is a keyboard-focusable <button> trigger
    const loopTitleBtn = within(loopRow).getByRole('button', { name: 'Coastal Utility Bill Follow-up' })
    fireEvent.click(loopTitleBtn)
    const panel = await screen.findByTestId('unified-action-panel')
    expect(panel.textContent).toContain('Coastal Utility Bill Follow-up')

    // Close panel, then verify Edit Note still opens inline form without reopening panel
    fireEvent.click(within(panel).getByRole('button', { name: 'Close action panel' }))
    expect(screen.queryByTestId('unified-action-panel')).toBeNull()

    fireEvent.click(within(loopRow).getByRole('button', { name: 'Edit Note' }))
    expect(within(loopRow).getByRole('textbox', { name: /Edit note for Coastal Utility Bill Follow-up/i })).toBeTruthy()
    expect(screen.queryByTestId('unified-action-panel')).toBeNull()

    // Switch to Everything tab and click keyboard-focusable title button to open RecordActionPanel
    const tablist = screen.getByRole('tablist', { name: 'MyBox tabs' })
    fireEvent.click(within(tablist).getByRole('tab', { name: /Everything/ }))
    const everythingRow = await screen.findByTestId(`mybox-record-${ids.dealId}`)
    const dealTitleBtn = within(everythingRow).getByRole('button', { name: 'Diagnostic Analyzer Deal' })
    fireEvent.click(dealTitleBtn)
    const panel2 = await screen.findByTestId('unified-action-panel')
    expect(panel2.textContent).toContain('Diagnostic Analyzer Deal')
  })

  it('does not re-open a closed RecordActionPanel when an in-flight handlePanelMutated refresh finishes (Major #5)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW.toISOString()) })
    const ids = await seedLifeMapRecords(api)

    let releaseReload!: () => void
    let lifeMapCalls = 0
    const baseViews = (await import('../../api/views')).createStandInViewsApi(api, () => FIXED_NOW)
    const gatedViews: ViewsApi = {
      getLifeMap: async (opts) => {
        lifeMapCalls += 1
        if (lifeMapCalls >= 2) {
          await new Promise<void>((resolve) => {
            releaseReload = resolve
          })
        }
        return baseViews.getLifeMap(opts)
      },
      getLifeMapHistory: (opts) => baseViews.getLifeMapHistory(opts),
      getOutbox: (opts) => baseViews.getOutbox(opts),
    }

    render(
      <ApiProvider api={api}>
        <MyBox viewsApi={gatedViews} now={() => FIXED_NOW} />
      </ApiProvider>,
    )

    const loopRow = await screen.findByTestId(`lifemap-item-${ids.loopId}`)
    fireEvent.click(within(loopRow).getByRole('button', { name: 'Coastal Utility Bill Follow-up' }))
    const panel = await screen.findByTestId('unified-action-panel')

    const getRecordSpy = vi.spyOn(api, 'getRecord')
    // Trigger a panel mutation (Do it! archives the mail -> invokes handlePanelMutated -> awaits gated getLifeMap)
    fireEvent.click(within(panel).getByRole('button', { name: /Do it!/i }))
    await waitFor(() => expect(lifeMapCalls).toBeGreaterThanOrEqual(2))

    // User closes the panel while handlePanelMutated is still awaiting loadLifeMap()
    fireEvent.click(within(panel).getByRole('button', { name: 'Close action panel' }))
    expect(screen.queryByTestId('unified-action-panel')).toBeNull()

    // Resolve the stale loadLifeMap(): panel MUST stay closed and never call getRecord for the stale selection
    releaseReload()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('unified-action-panel')).toBeNull()
    expect(getRecordSpy).not.toHaveBeenCalled()
  })
})



