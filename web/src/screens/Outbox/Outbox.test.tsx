// @vitest-environment jsdom
// E4 acceptance: Outbox and receipts screen shows what was done, when, Gmail/provider answer,
// and clearly highlights a failed receipt as failed.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Outbox } from './Outbox'

async function renderOutbox(prepare?: (api: StandInApi) => Promise<void>) {
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={api}>
      <Outbox />
    </ApiProvider>,
  )
  await screen.findByRole('heading', { name: 'Outbox' })
  return api
}

afterEach(cleanup)

describe('Outbox', () => {
  it('shows committed receipts with what was done, when, and provider answer', async () => {
    await renderOutbox()
    const committed = await screen.findByTestId('outbox-item-action-4')
    expect(committed.getAttribute('data-outcome')).toBe('committed')
    expect(committed.textContent).toContain('Copy to archive ([ARCHIVE FOLDER])')
    expect(committed.textContent).toContain('Done')
    expect(committed.textContent).toContain('2026-12-13 23:05 UTC')
    expect(committed.textContent).toContain('Files copied')
    expect(committed.textContent).toContain('[ARCHIVE FOLDER]')
  })

  it('clearly shows a failed receipt as failed with the reason and provider response', async () => {
    await renderOutbox()
    const failed = await screen.findByTestId('outbox-item-action-5')
    expect(failed.getAttribute('data-outcome')).toBe('failed')
    expect(failed.textContent).toContain('Send email to [LAB ADDRESS] — "Earlier request"')
    expect(within(failed).getByTestId('failed-receipt-notice').textContent).toContain(
      'the mail provider refused the connection',
    )
    expect(failed.textContent).toContain('Failed')
    expect(failed.textContent).toContain('connection refused')
    expect(failed.textContent).toContain('2026-12-13 18:05 UTC')
  })

  it('filters between all items, receipts, failed receipts, and waiting approvals', async () => {
    await renderOutbox()
    await screen.findByTestId('outbox-item-action-4')

    const filters = screen.getByRole('group', { name: 'Outbox filters' })
    fireEvent.click(within(filters).getByRole('button', { name: /Failed/ }))
    expect(screen.getByTestId('outbox-item-action-5')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-action-4')).toBeNull()
    expect(screen.queryByTestId('outbox-item-action-1')).toBeNull()

    fireEvent.click(within(filters).getByRole('button', { name: /Receipts/ }))
    expect(screen.getByTestId('outbox-item-action-4')).toBeTruthy()
    expect(screen.getByTestId('outbox-item-action-5')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-action-1')).toBeNull()

    fireEvent.click(within(filters).getByRole('button', { name: /Waiting/ }))
    expect(screen.getByTestId('outbox-item-action-1')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-action-4')).toBeNull()
  })

  it('marks waiting items with kill switch status and links to Approvals without approving here', async () => {
    await renderOutbox(async (api) => {
      await api.setKillSwitch(true, 'outbox-kill-1')
    })
    const waiting = await screen.findByTestId('outbox-item-action-1')
    expect(waiting.textContent).toContain('Waiting: kill switch')
    expect(within(waiting).getByRole('link', { name: 'Review in Approvals' }).getAttribute('href')).toBe('/approvals')
    expect(within(waiting).queryByRole('button', { name: /Approve/ })).toBeNull()
  })

  it('shows an error alert if loading outbox items fails', async () => {
    await renderOutbox(async (api) => {
      api.listActionProposals = () => Promise.reject(new Error('network down'))
    })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('Could not load the outbox and receipts.')
  })
})
