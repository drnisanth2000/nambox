// @vitest-environment jsdom
// GB9 Outbox Action History Ledger tests:
// - 3 tabs: Scheduled | Running / Queue | Done / History
// - Failed receipts clearly highlighted with real provider reason (ignoring conflicted audit events)
// - Expanding a row lets the owner edit kept summaries (writing a new immutable §11 version),
//   pause/tweak learned rules (via editRule), and propose reversible undo/restore
//   (approval-gated proposal; NEVER claims "Restored" when only proposed).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Outbox, type OutboxProps } from './Outbox'

const FIXED_NOW = '2026-12-14T09:00:00Z'

async function renderOutbox(prepare?: (api: StandInApi) => Promise<void>, props?: OutboxProps) {
  const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={api}>
      <Outbox {...props} />
    </ApiProvider>,
  )
  await screen.findByRole('heading', { name: 'Outbox' })
  return api
}

afterEach(cleanup)

describe('Outbox (GB9 Action History Ledger)', () => {
  it('shows committed and failed receipts in Done / History and switches to Scheduled and Running / Queue tabs', async () => {
    await renderOutbox()

    const committed = await screen.findByTestId('outbox-item-action-4')
    expect(committed.getAttribute('data-outcome')).toBe('committed')
    expect(committed.textContent).toContain('Copy to archive ([ARCHIVE FOLDER])')
    expect(committed.textContent).toContain('Done')
    expect(committed.textContent).toContain('2026-12-13 23:05 UTC')

    const failed = screen.getByTestId('outbox-item-action-5')
    expect(failed.getAttribute('data-outcome')).toBe('failed')
    expect(within(failed).getByTestId('failed-receipt-notice').textContent).toContain(
      'the mail provider refused the connection',
    )

    // Filter Done / History to Failed only
    const filters = screen.getByRole('group', { name: 'History filters' })
    fireEvent.click(within(filters).getByRole('button', { name: 'Failed' }))
    expect(screen.getByTestId('outbox-item-action-5')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-action-4')).toBeNull()

    // Switch to Scheduled tab
    const tabs = screen.getByRole('tablist', { name: 'Outbox tabs' })
    fireEvent.click(within(tabs).getByRole('tab', { name: /Scheduled/ }))
    expect(await screen.findByTestId('outbox-item-action-1')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-action-4')).toBeNull()
  })

  it('shows kill switch status on Scheduled items without approving in place', async () => {
    await renderOutbox(
      async (api) => {
        await api.setKillSwitch(true, 'outbox-kill-1')
      },
      { initialTab: 'scheduled' },
    )
    const waiting = await screen.findByTestId('outbox-item-action-1')
    expect(waiting.textContent).toContain('Scheduled: kill switch on')
    expect(within(waiting).queryByRole('button', { name: /Approve/ })).toBeNull()
  })

  it('expanding a row edits kept summary (immutable new version), pauses a learned rule, and proposes approval-gated undo without claiming Restored', async () => {
    let createdMailId = ''
    let committedTrashActionId = ''
    let ruleId = ''

    const api = await renderOutbox(async (a) => {
      // Create a canonical mail record and a committed mail.trash action linked to it.
      const prop = await a.createProposal(
        {
          origin: 'rule',
          rationale: 'Seed mail for Outbox edit & undo',
          items: [
            {
              record_id: null,
              kind: 'mail',
              base_version_id: null,
              set: {
                title: 'Vendor Invoice #882',
                kept_summary: 'Initial summary before edit',
              },
            },
          ],
        },
        'outbox-seed-mail-1',
      )
      const [ver] = await a.approveProposal(prop.id, [prop.items[0]!.content_hash], 'outbox-seed-mail-approve-1')
      createdMailId = ver!.record_id

      const rule = await a.createRule(
        {
          name: 'Auto-file vendor receipts',
          when: { subject_has: 'Vendor Invoice' },
          then: { add_tags: ['Clinic'], action: 'archive' },
        },
        'outbox-seed-rule-1',
      )
      ruleId = rule.id

      const trashAct = await a.createActionProposal(
        'mail.trash',
        { mail_id: createdMailId },
        'Move processed invoice to Trash',
        createdMailId,
        'outbox-seed-trash-1',
      )
      const approved = await a.approveAction(trashAct.id, trashAct.action_hash, 'outbox-seed-trash-approve-1')
      committedTrashActionId = approved.id

      // Mark the approved action as committed in listActionProposals for this test to exercise committed undo
      const origList = a.listActionProposals.bind(a)
      a.listActionProposals = async (opts) => {
        const items = await origList(opts)
        return items.map((it) =>
          it.id === committedTrashActionId
            ? { ...it, outcome: 'committed', origin: 'rule', on_behalf_of: rule.name }
            : it,
        )
      }
    })

    const card = await screen.findByTestId(`outbox-item-${committedTrashActionId}`)
    fireEvent.click(within(card).getByTestId(`outbox-expand-${committedTrashActionId}`))

    const drawer = await within(card).findByTestId(`outbox-drawer-${committedTrashActionId}`)

    // 1. Edit kept summary -> writes new immutable record_versions row (seq 2)
    const summaryInput = within(drawer).getByRole('textbox', { name: 'Edit kept summary' })
    fireEvent.change(summaryInput, { target: { value: 'Updated Q4 vendor invoice summary' } })
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save Summary' }))

    await waitFor(async () => {
      const rec = await api.getRecord(createdMailId)
      expect(rec.current.seq).toBe(2)
      expect(rec.current.fields.kept_summary).toBe('Updated Q4 vendor invoice summary')
    })

    // 2. Pause learned rule -> calls editRule
    const ruleRow = within(drawer).getByTestId(`outbox-rule-${ruleId}`)
    fireEvent.click(within(ruleRow).getByRole('button', { name: 'Pause Rule' }))
    await waitFor(async () => {
      const rules = await api.listRules()
      expect(rules.find((r) => r.id === ruleId)?.enabled).toBe(false)
    })

    // 3. Propose reversible undo -> creates pending approval-gated proposal, NEVER claims "Restored"
    const undoBtn = within(drawer).getByTestId(`outbox-undo-btn-${committedTrashActionId}`)
    fireEvent.click(undoBtn)
    const notice = await within(card).findByTestId(`outbox-notice-${committedTrashActionId}`)
    expect(notice.textContent).toContain('Undo proposed — awaiting your approval')
    expect(notice.textContent).not.toMatch(/\bRestored\b/i)

    const allActions = await api.listActionProposals({ include: 'all' })
    const undoProposal = allActions.find((a) => a.action_type === 'mail.untrash_batch')
    expect(undoProposal).toBeTruthy()
    expect(undoProposal!.state).toBe('pending')
  })

  it('shows an error alert with Retry if loading outbox items fails', async () => {
    const listSpy = vi.fn().mockRejectedValue(new Error('network down'))
    await renderOutbox(async (api) => {
      api.listActionProposals = listSpy
    })
    const alert = await screen.findByTestId('outbox-error')
    expect(alert.textContent).toContain('network down')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2))
  })

  it('ignores later conflicted audit events so failed receipts keep their real provider reason', async () => {
    await renderOutbox(async (api) => {
      const origAudit = await api.getAudit()
      api.getAudit = async () => [
        {
          id: 'audit-conflict-top',
          at: '2026-12-14T08:59:00Z',
          actor: 'owner',
          action: 'action.approve',
          outcome: 'conflicted',
          proposal_id: null,
          action_proposal_id: 'action-5',
          record_ids: [],
          content_hash: null,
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
