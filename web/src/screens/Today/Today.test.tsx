// @vitest-environment jsdom
// E1 acceptance: unread left of the starting 400, waiting approvals,
// budget question with inline answer, and "waiting: kill switch" items.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import type { NamBoxApi } from '../../api/contract'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { loadAllMail, Today } from './Today'

async function renderToday(
  prepare?: (api: StandInApi) => Promise<void>,
  opts: { lose?: { method: string; times: number }; wrap?: (api: StandInApi) => NamBoxApi } = {},
) {
  let lost = 0
  const api = await StandInApi.create({
    clock: fixedClock('2026-12-14T09:00:00Z'),
    loseResponseAfterWrite: (m) => (m === opts.lose?.method && lost < opts.lose.times ? (lost += 1, true) : false),
  })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={opts.wrap ? opts.wrap(api) : api}>
      <Today />
    </ApiProvider>,
  )
  return api
}

afterEach(cleanup)

describe('Today', () => {
  it('shows unread mail left of the starting 400 and excludes trashed mail', async () => {
    await renderToday()
    expect(await screen.findByTestId('unread-count')).toHaveProperty('textContent', '3')
    const unreadCard = screen.getByRole('region', { name: 'Unread mail' })
    expect(unreadCard.textContent).toContain('left of the starting 400')
    expect(within(unreadCard).getByRole('link', { name: 'Open Inbox' }).getAttribute('href')).toBe('/inbox')

    cleanup()

    await renderToday(async (api) => {
      const m = await api.getRecord('mail-3')
      await api.editRecord('mail-3', m.current.id, m.current.content_hash, { trashed: true }, 'test-trash-1')
    })
    expect(await screen.findByTestId('unread-count')).toHaveProperty('textContent', '2')
  })

  it('shows waiting approvals count with breakdown and links to /approvals', async () => {
    await renderToday()
    expect(await screen.findByTestId('waiting-approvals-count')).toHaveProperty('textContent', '6')
    const approvalsCard = screen.getByRole('region', { name: 'Waiting approvals' })
    expect(approvalsCard.textContent).toContain('3 content proposals · 3 outside actions')
    expect(within(approvalsCard).getByRole('link', { name: 'Review in Approvals' }).getAttribute('href')).toBe('/approvals')
  })

  it('shows the open study budget question and lets the owner add funds', async () => {
    const api = await renderToday()
    const card = await screen.findByTestId('budget-question-study')
    expect(card.textContent).toContain('Study AI budget has reached its $50.00 limit')
    expect(card.textContent).toContain('Ordinary AI budget keeps running')

    const input = within(card).getByLabelText('Add funds (USD)')
    fireEvent.change(input, { target: { value: '30' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Add funds' }))

    expect(await screen.findByText('No budget questions waiting.')).toBeTruthy()
    const budgets = await api.getBudgets()
    expect(budgets.questions).toEqual([])
    expect(budgets.study.limit_usd).toBe(80)
    expect(budgets.study.paused).toBe(false)
  })

  it('lets the owner pause the budget until next month', async () => {
    const api = await renderToday()
    const card = await screen.findByTestId('budget-question-study')
    fireEvent.click(within(card).getByRole('button', { name: 'Pause until next month' }))

    expect(await screen.findByText('No budget questions waiting.')).toBeTruthy()
    const budgets = await api.getBudgets()
    expect(budgets.questions).toEqual([])
    expect(budgets.study.paused).toBe(true)
    expect(budgets.ordinary.paused).toBe(false)
  })

  it('rejects a non-positive dollar amount without calling the server', async () => {
    const api = await renderToday()
    const card = await screen.findByTestId('budget-question-study')
    fireEvent.change(within(card).getByLabelText('Add funds (USD)'), { target: { value: '0' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Add funds' }))

    expect(await within(card).findByRole('alert')).toHaveProperty('textContent', 'Enter a dollar amount above zero.')
    expect((await api.getBudgets()).questions).toHaveLength(1)
  })

  it('retries answering a budget question with the same key when a response is lost', async () => {
    const api = await renderToday(undefined, { lose: { method: 'answerBudgetQuestion', times: 1 } })
    const card = await screen.findByTestId('budget-question-study')
    fireEvent.click(within(card).getByRole('button', { name: 'Add funds' }))

    expect(await screen.findByText('No budget questions waiting.')).toBeTruthy()
    expect((await api.getBudgets()).study.limit_usd).toBe(75)
  })

  it('shows waiting: kill switch items and /settings link when the kill switch is on', async () => {
    await renderToday(async (api) => {
      await api.setKillSwitch(true, 'test-ks-on')
    })
    expect(await screen.findByTestId('kill-switch-waiting-count')).toHaveProperty('textContent', '3')

    const summary = screen.getByRole('region', { name: 'Kill switch summary' })
    expect(within(summary).getByRole('link', { name: 'Manage in Settings' }).getAttribute('href')).toBe('/settings')

    const section = await screen.findByRole('region', { name: 'Waiting on the kill switch' })
    expect(within(section).getByRole('link', { name: 'Open Settings' }).getAttribute('href')).toBe('/settings')
    const items = within(section).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(section.textContent).toContain('Open link')
    expect(section.textContent).toContain('Copy to archive')
    expect(section.textContent).toContain('Send email')
    expect(section.textContent).toContain('waiting: kill switch')
    expect(section.textContent).not.toContain('action-1')
  })

  it('keeps showing held kill-switch label actions after the switch turns off', async () => {
    await renderToday(async (api) => {
      await api.setKillSwitch(true, 'test-ks-1')
      const m = await api.getRecord('mail-2')
      await api.tagMail('mail-2', m.current.id, m.current.content_hash, ['College'], 'test-tag-ks')
      await api.setKillSwitch(false, 'test-ks-2')
    })
    expect(await screen.findByTestId('kill-switch-waiting-count')).toHaveProperty('textContent', '1')
    const section = await screen.findByRole('region', { name: 'Waiting on the kill switch' })
    expect(section.textContent).toContain('Add Gmail label')
    expect(section.textContent).toContain('waiting: kill switch')
  })

  it('shows alerts when reads fail without breaking the rest of Today', async () => {
    await renderToday(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'getBudgets') return () => Promise.reject(new Error('offline'))
          const v = Reflect.get(target, prop, receiver) as unknown
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })
    expect(await screen.findByTestId('unread-count')).toHaveProperty('textContent', '3')
    expect(await screen.findByText('AI budgets could not load.')).toBeTruthy()
  })
})

describe('loadAllMail', () => {
  it('reads every page until next_cursor is null', async () => {
    const fake = {
      queryRecords: async (q: { cursor?: string | null }) => {
        if (!q.cursor) return { rows: [{ id: 'mail-1' }, { id: 'mail-2' }], next_cursor: 'p2' }
        return { rows: [{ id: 'mail-3' }], next_cursor: null }
      },
    } as unknown as NamBoxApi
    expect(await loadAllMail(fake)).toHaveLength(3)
  })

  it('throws on a repeated cursor instead of looping', async () => {
    const fake = {
      queryRecords: async () => ({ rows: [], next_cursor: 'loop' }),
    } as unknown as NamBoxApi
    await expect(loadAllMail(fake)).rejects.toThrow('The mail list repeated a page')
  })
})
