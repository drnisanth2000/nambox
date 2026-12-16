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

  it('shows approved-but-waiting and superseded actions without a broken Approvals link', async () => {
    await renderOutbox(async (api) => {
      const baseList = await api.listActionProposals({ include: 'all' })
      api.listActionProposals = async () => [
        {
          ...baseList[0]!,
          id: 'action-queued',
          state: 'approved',
          outcome: null,
          decided_at: '2026-12-14T08:50:00Z',
        },
        {
          ...baseList[0]!,
          id: 'action-superseded',
          state: 'superseded',
          outcome: null,
          decided_at: '2026-12-14T08:40:00Z',
        },
      ]
    })

    const queued = await screen.findByTestId('outbox-item-action-queued')
    expect(queued.getAttribute('data-outcome')).toBe('queued')
    expect(queued.textContent).toContain('Approved — waiting to run')
    expect(within(queued).queryByRole('link', { name: 'Review in Approvals' })).toBeNull()

    const superseded = screen.getByTestId('outbox-item-action-superseded')
    expect(superseded.getAttribute('data-outcome')).toBe('superseded')
    expect(superseded.textContent).toContain('Superseded')
    expect(within(superseded).queryByRole('link', { name: 'Review in Approvals' })).toBeNull()
  })

  it('ignores later conflicted audit events so failed receipts keep their real provider reason', async () => {
    await renderOutbox(async (api) => {
      const origAudit = await api.getAudit()
      api.getAudit = async () => [
        {
          id: 'audit-conflict-top',
          at: '2026-12-14T08:59:00Z',
          actor: { kind: 'owner', id: 'owner' },
          action: 'action.approve',
          outcome: 'conflicted',
          record_id: null,
          proposal_id: null,
          action_proposal_id: 'action-5',
          version_id: null,
          reason: 'proposal_not_pending',
          receipt: null,
        },
        ...origAudit,
      ]
    })

    const failed = await screen.findByTestId('outbox-item-action-5')
    const notice = within(failed).getByTestId('failed-receipt-notice')
    expect(notice.textContent).toContain('the mail provider refused the connection')
    expect(notice.textContent).not.toContain('proposal_not_pending')
  })
})
