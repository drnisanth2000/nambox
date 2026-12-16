// @vitest-environment jsdom
// E5 acceptance: tick boxes select/deselect mails, unticking changes the shown batch hash,
// approving moves only the ticked mails via mail.trash_batch with the shown hash (recoverable
// Gmail Trash, never delete forever), kill switch blocks approval, and Undo creates and lets
// the owner approve a separate mail.untrash_batch action proposal bound to its own hash.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { actionHash } from '../../api/hash'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Cleanup } from './Cleanup'

async function renderCleanup(prepare?: (api: StandInApi) => Promise<void>) {
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={api}>
      <Cleanup />
    </ApiProvider>,
  )
  await screen.findByText('Invoice for November')
  return api
}

afterEach(cleanup)

describe('Cleanup', () => {
  it('shows non-trashed mails ticked by default and allows ticking and unticking', async () => {
    await renderCleanup()
    expect(screen.getByRole('heading', { name: 'Clean-up' })).toBeTruthy()
    expect(screen.getByText(/Moves ticked mail to Gmail Trash \(recoverable\)/)).toBeTruthy()
    expect(await screen.findByText('3 of 3 ticked')).toBeTruthy()

    const invoiceBox = screen.getByLabelText(/Invoice for November/) as HTMLInputElement
    expect(invoiceBox.checked).toBe(true)

    fireEvent.click(invoiceBox)
    expect(invoiceBox.checked).toBe(false)
    expect(screen.getByText('2 of 3 ticked')).toBeTruthy()

    fireEvent.click(invoiceBox)
    expect(invoiceBox.checked).toBe(true)
    expect(screen.getByText('3 of 3 ticked')).toBeTruthy()
  })

  it('unticking a mail immediately updates the shown batch hash', async () => {
    await renderCleanup()
    const expectedAll = await actionHash('mail.trash_batch', { mail_ids: ['mail-1', 'mail-2', 'mail-3'] })
    const expectedTwo = await actionHash('mail.trash_batch', { mail_ids: ['mail-2', 'mail-3'] })

    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(expectedAll)
    })

    fireEvent.click(screen.getByLabelText(/Invoice for November/))

    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(expectedTwo)
    })
    expect(expectedTwo).not.toBe(expectedAll)
  })

  it('approving moves only the ticked mails via mail.trash_batch with the exact shown hash', async () => {
    const api = await renderCleanup()
    const approveSpy = vi.spyOn(api, 'approveAction')

    // Untick mail-1 so only mail-2 and mail-3 are ticked
    await screen.findByText('3 of 3 ticked')
    fireEvent.click(screen.getByLabelText(/Invoice for November/))
    const expectedHash = await actionHash('mail.trash_batch', { mail_ids: ['mail-2', 'mail-3'] })

    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(expectedHash)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Move ticked to Trash' }))

    await waitFor(async () => {
      const all = await api.listActionProposals({ include: 'all' })
      expect(all.some((a) => a.action_type === 'mail.trash_batch' && a.outcome === 'committed')).toBe(true)
    })

    const all = await api.listActionProposals({ include: 'all' })
    const trashBatch = all.find((a) => a.action_type === 'mail.trash_batch')!
    expect(trashBatch.outcome).toBe('committed')
    expect(trashBatch.params).toEqual({ mail_ids: ['mail-2', 'mail-3'] })
    expect(trashBatch.action_hash).toBe(expectedHash)
    expect(all.some((a) => a.action_type === 'mail.delete_forever')).toBe(false)
    expect(approveSpy).toHaveBeenCalledWith(trashBatch.id, expectedHash, expect.any(String))

    // Only unticked mail-1 remains in the clean-up candidate list
    await waitFor(() => {
      const list = screen.getByRole('list', { name: 'Clean-up mail list' })
      expect(within(list).getByText('Invoice for November')).toBeTruthy()
      expect(within(list).queryByText('Timetable change')).toBeNull()
      expect(within(list).queryByText('Weekly newsletter')).toBeNull()
    })

    // The committed batch appears in Moved to Gmail Trash
    const batchItem = await screen.findByTestId('trashed-batch')
    expect(batchItem.textContent).toContain('Timetable change')
    expect(batchItem.textContent).toContain('Weekly newsletter')
  })

  it('undo creates and lets the owner approve a separate mail.untrash_batch action proposal', async () => {
    const api = await renderCleanup()

    // Untick mail-1 and trash mail-2 + mail-3
    fireEvent.click(screen.getByLabelText(/Invoice for November/))
    const trashHash = await actionHash('mail.trash_batch', { mail_ids: ['mail-2', 'mail-3'] })
    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(trashHash)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Move ticked to Trash' }))

    const batchItem = await screen.findByTestId('trashed-batch')
    fireEvent.click(within(batchItem).getByRole('button', { name: 'Undo' }))

    // Undo creates a pending mail.untrash_batch proposal bound to its own action_hash
    const pendingUndo = await screen.findByTestId('pending-undo')
    const afterPropose = await api.listActionProposals({ include: 'all' })
    const trashAction = afterPropose.find((a) => a.action_type === 'mail.trash_batch')!
    const untrashAction = afterPropose.find((a) => a.action_type === 'mail.untrash_batch')!
    expect(untrashAction.state).toBe('pending')
    expect(untrashAction.params).toEqual({ mail_ids: ['mail-2', 'mail-3'], undoes_action_id: trashAction.id })
    expect(within(pendingUndo).getByTestId('undo-hash').textContent).toBe(untrashAction.action_hash)

    // Approving undo commits mail.untrash_batch and restores the mails (unticked)
    const approveSpy = vi.spyOn(api, 'approveAction')
    fireEvent.click(within(pendingUndo).getByRole('button', { name: 'Approve undo' }))

    await waitFor(async () => {
      const latest = await api.listActionProposals({ include: 'all' })
      expect(latest.find((a) => a.id === untrashAction.id)?.outcome).toBe('committed')
    })
    expect(approveSpy).toHaveBeenCalledWith(untrashAction.id, untrashAction.action_hash, expect.any(String))

    expect(await screen.findByText('Undone')).toBeTruthy()
    const list = screen.getByRole('list', { name: 'Clean-up mail list' })
    expect(within(list).getByText('Timetable change')).toBeTruthy()
    expect(within(list).getByText('Weekly newsletter')).toBeTruthy()
    // Restored mails are not auto-ticked
    expect((screen.getByLabelText(/Timetable change/) as HTMLInputElement).checked).toBe(false)
  })

  it('respects the kill switch by disabling Move ticked to Trash and Approve undo', async () => {
    await renderCleanup(async (api) => {
      const p = await api.createActionProposal('mail.trash_batch', { mail_ids: ['mail-3'] }, 'Clean up', null, 'k-1')
      await api.approveAction(p.id, p.action_hash, 'k-2')
      await api.createActionProposal('mail.untrash_batch', { mail_ids: ['mail-3'], undoes_action_id: p.id }, 'Undo', null, 'k-3')
      await api.setKillSwitch(true, 'k-4')
    })

    expect(await screen.findByText(/kill switch is on/i)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Move ticked to Trash' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Approve undo' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('surfaces an error and keeps mails ticked when provider execution fails', async () => {
    const api = await renderCleanup()
    vi.spyOn(api, 'approveAction').mockImplementation(async (id, hash) => {
      const waiting = await api.listActionProposals({ include: 'waiting' })
      const proposal = waiting.find((a) => a.id === id)
      return {
        ...(proposal ?? {
          id,
          action_type: 'mail.trash_batch' as const,
          params: { mail_ids: ['mail-1', 'mail-2', 'mail-3'] },
          action_hash: hash,
          origin: 'owner' as const,
          on_behalf_of: null,
          rationale: 'Clean up',
          expires_at: '2026-12-15T09:00:00Z',
          about_record_id: null,
          created_at: '2026-12-14T09:00:00Z',
          owner_note: null,
        }),
        state: 'approved',
        decided_at: '2026-12-14T09:00:00Z',
        outcome: 'failed',
        receipt: { error: 'provider_failed' },
      }
    })

    const expectedHash = await actionHash('mail.trash_batch', { mail_ids: ['mail-1', 'mail-2', 'mail-3'] })
    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(expectedHash)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Move ticked to Trash' }))

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/Check Outbox/i)
    // Ticked selection was not cleared on failure
    expect((screen.getByLabelText(/Invoice for November/) as HTMLInputElement).checked).toBe(true)
  })

  it('reuses a matching pending mail.trash_batch proposal instead of creating a duplicate', async () => {
    const api = await renderCleanup(async (a) => {
      await a.createActionProposal('mail.trash_batch', { mail_ids: ['mail-1', 'mail-2', 'mail-3'] }, 'Clean up', null, 'k-pre')
    })
    const createSpy = vi.spyOn(api, 'createActionProposal')

    const expectedHash = await actionHash('mail.trash_batch', { mail_ids: ['mail-1', 'mail-2', 'mail-3'] })
    await waitFor(() => {
      expect(screen.getByTestId('batch-hash').textContent).toBe(expectedHash)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Move ticked to Trash' }))

    await waitFor(async () => {
      const all = await api.listActionProposals({ include: 'all' })
      expect(all.filter((a) => a.action_type === 'mail.trash_batch')).toHaveLength(1)
      expect(all[0]?.outcome).toBe('committed')
    })
    expect(createSpy).not.toHaveBeenCalled()
  })
})
