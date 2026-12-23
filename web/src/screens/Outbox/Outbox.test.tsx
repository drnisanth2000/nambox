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

  it('respects kill switch on Scheduled Approve button and allows approving/refusing pending action and record proposals with exact §11 hashes (#1)', async () => {
    const api = await renderOutbox(
      async (a) => {
        await a.setKillSwitch(true, 'outbox-kill-1')
      },
      { initialTab: 'scheduled' },
    )
    const waiting = await screen.findByTestId('outbox-item-action-1')
    expect(waiting.textContent).toContain('Scheduled: kill switch on')
    const disabledApprove = within(waiting).getByTestId('outbox-approve-action-action-1') as HTMLButtonElement
    expect(disabledApprove.disabled).toBe(true)

    // Turn kill switch off -> Approve button is enabled and passes exact action_hash.
    await api.setKillSwitch(false, 'outbox-kill-off-1')
    const approveActionSpy = vi.spyOn(api, 'approveAction')
    const approveProposalSpy = vi.spyOn(api, 'approveProposal')
    const refuseProposalSpy = vi.spyOn(api, 'refuseProposal')

    // Pending record proposals from stand-in fixtures are visible on Scheduled tab.
    const pendingProposals = await api.listProposals({ include: 'waiting' })
    expect(pendingProposals.length).toBeGreaterThanOrEqual(2)
    const firstProp = pendingProposals[0]!
    const secondProp = pendingProposals[1]!

    const propCard1 = await screen.findByTestId(`outbox-proposal-${firstProp.id}`)
    fireEvent.click(within(propCard1).getByTestId(`outbox-approve-proposal-${firstProp.id}`))
    await waitFor(() => {
      expect(approveProposalSpy).toHaveBeenCalledWith(
        firstProp.id,
        firstProp.items.map((i) => i.content_hash),
        expect.stringContaining(`outbox-approve-proposal-${firstProp.id}`),
      )
    })

    const propCard2 = await screen.findByTestId(`outbox-proposal-${secondProp.id}`)
    fireEvent.click(within(propCard2).getByTestId(`outbox-refuse-proposal-${secondProp.id}`))
    await waitFor(() => {
      expect(refuseProposalSpy).toHaveBeenCalledWith(
        secondProp.id,
        'not_wanted',
        '',
        expect.stringContaining(`outbox-refuse-proposal-${secondProp.id}`),
      )
    })

    // Approve pending action proposal with exact action_hash.
    const actionsBefore = await api.listActionProposals({ include: 'waiting' })
    const targetAction = actionsBefore.find((a) => a.id === 'action-1')!
    const waitingCard = await screen.findByTestId('outbox-item-action-1')
    const approveBtn = within(waitingCard).getByTestId('outbox-approve-action-action-1') as HTMLButtonElement
    await waitFor(() => expect(approveBtn.disabled).toBe(false))
    fireEvent.click(approveBtn)
    await waitFor(() => {
      expect(approveActionSpy).toHaveBeenCalledWith(
        'action-1',
        targetAction.action_hash,
        expect.stringContaining('outbox-approve-action-action-1'),
      )
    })
  })

  it('expanding a row edits kept summary (immutable new version), pauses a learned rule, and proposes approval-gated undo without claiming Restored or leaking raw UUID in rationale (#7)', async () => {
    let createdMailId = ''
    let committedTrashActionId = ''
    let ruleId = ''

    const api = await renderOutbox(async (a) => {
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

    // 3. Propose reversible undo -> creates pending approval-gated proposal, NEVER claims "Restored", NO raw ID in rationale
    const undoBtn = within(drawer).getByTestId(`outbox-undo-btn-${committedTrashActionId}`)
    fireEvent.click(undoBtn)
    const notice = await within(card).findByTestId(`outbox-notice-${committedTrashActionId}`)
    expect(notice.textContent).toContain('Undo proposed — awaiting your approval')
    expect(notice.textContent).not.toMatch(/\bRestored\b/i)

    const allActions = await api.listActionProposals({ include: 'all' })
    const undoProposal = allActions.find((a) => a.action_type === 'mail.untrash_batch')
    expect(undoProposal).toBeTruthy()
    expect(undoProposal!.state).toBe('pending')
    expect(undoProposal!.rationale).toBe('Undo move to Trash')
    expect(undoProposal!.rationale).not.toContain(committedTrashActionId)
    expect(undoProposal!.params.undoes_action_id).toBe(committedTrashActionId)
  })

  it('shows an error alert with Retry if loading outbox items fails, and surfaces load-more errors (#8)', async () => {
    const listSpy = vi.fn().mockRejectedValue(new Error('network down'))
    await renderOutbox(async (api) => {
      api.listActionProposals = listSpy
    })
    const alert = await screen.findByTestId('outbox-error')
    expect(alert.textContent).toContain('network down')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2))

    cleanup()
    const api2 = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const viewsApi = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi
        .fn()
        .mockResolvedValueOnce({
          tab: 'done',
          counts: { scheduled: 0, queue: 0, done: 2, total: 2 },
          items: [],
          next_cursor: 'cursor-page-2',
        })
        .mockRejectedValueOnce(new Error('page 2 timeout')),
    }
    render(
      <ApiProvider api={api2}>
        <Outbox viewsApi={viewsApi} />
      </ApiProvider>,
    )
    const loadMoreBtn = await screen.findByRole('button', { name: 'Load more' })
    fireEvent.click(loadMoreBtn)
    const loadMoreAlert = await screen.findByTestId('outbox-load-more-error')
    expect(loadMoreAlert.textContent).toContain('page 2 timeout')
  })

  it('ignores stale out-of-order tab responses in Outbox (#4)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    let resolveDone!: (val: Awaited<ReturnType<NonNullable<OutboxProps['viewsApi']>['getOutbox']>>) => void
    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn<NonNullable<OutboxProps['viewsApi']>['getOutbox']>((params) => {
        if (params?.tab === 'done') {
          return new Promise((res) => {
            resolveDone = res
          })
        }
        return Promise.resolve({
          tab: 'scheduled',
          counts: { scheduled: 1, queue: 0, done: 0, total: 1 },
          items: [
            {
              id: 'fresh-scheduled-1',
              action_type: 'mail.archive',
              params: { mail_id: 'm1' },
              action_hash: 'h-fresh',
              state: 'pending',
              origin: 'owner',
              on_behalf_of: null,
              rationale: 'Fresh scheduled item',
              expires_at: FIXED_NOW,
              about_record_id: null,
              created_at: FIXED_NOW,
              decided_at: null,
              outcome: null,
              receipt: null,
              owner_note: null,
              tab: 'scheduled',
              failure_reason: null,
              linked_record: null,
            },
          ],
          next_cursor: null,
        })
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="done" />
      </ApiProvider>,
    )

    // Switch to Scheduled before Done resolves.
    const tabs = screen.getByRole('tablist', { name: 'Outbox tabs' })
    fireEvent.click(within(tabs).getByRole('tab', { name: /Scheduled/ }))
    expect(await screen.findByTestId('outbox-item-fresh-scheduled-1')).toBeTruthy()

    // Now resolve the older Done request with stale data — must NOT overwrite Scheduled!
    resolveDone({
      tab: 'done',
      counts: { scheduled: 0, queue: 0, done: 1, total: 1 },
      items: [
        {
          id: 'stale-done-1',
          action_type: 'mail.archive',
          params: { mail_id: 'm2' },
          action_hash: 'h-stale',
          state: 'approved',
          origin: 'owner',
          on_behalf_of: null,
          rationale: 'Stale done item',
          expires_at: FIXED_NOW,
          about_record_id: null,
          created_at: FIXED_NOW,
          decided_at: FIXED_NOW,
          outcome: 'committed',
          receipt: null,
          owner_note: null,
          tab: 'done',
          failure_reason: null,
          linked_record: null,
        },
      ],
      next_cursor: null,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByTestId('outbox-item-fresh-scheduled-1')).toBeTruthy()
    expect(screen.queryByTestId('outbox-item-stale-done-1')).toBeNull()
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
