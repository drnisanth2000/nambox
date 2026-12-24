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
    expect(committed.textContent).toContain('Copy to Archive')
    expect(committed.textContent).toContain('Insurance renewal paperwork')
    expect(within(committed).getByTestId('outbox-status-badge-action-4').textContent).toBe('Done')
    expect(committed.textContent).toMatch(/\b\d{1,2}:\d{2}\s?(?:AM|PM)/i)
    expect(committed.textContent).not.toContain('UTC')
    expect(committed.textContent).not.toContain('Bound to')
    expect(committed.textContent).not.toMatch(/[0-9a-f]{32,}/i)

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
    expect(within(waiting).getByTestId('outbox-status-badge-action-1').textContent).toBe('Paused (kill switch)')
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
    expect(undoProposal!.rationale).toBe('Undo move to Bin')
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
    await waitFor(() =>
      expect(
        listSpy.mock.calls.filter((args) => (args[0] as { include?: string } | undefined)?.include === 'all'),
      ).toHaveLength(2),
    )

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

  it('renders full §11 record diffs (#23) and complete action parameters (#25) before Approve on Scheduled tab', async () => {
    const api = await renderOutbox(undefined, { initialTab: 'scheduled' })

    // Record proposal shows item title and old -> new facet values before Approve.
    const pendingProposals = await api.listProposals({ include: 'waiting' })
    const firstProp = pendingProposals[0]!
    const propCard = await screen.findByTestId(`outbox-proposal-${firstProp.id}`)
    const firstItem = firstProp.items[0]!
    const firstChange = firstItem.changes[0]!
    expect(propCard.textContent).toContain(String(firstChange.new))
    expect(propCard.textContent).toContain('→')

    // Pending action proposal shows complete ActionParams preview before Approve.
    const actionPreview = await screen.findByTestId('outbox-action-preview-action-1')
    expect(actionPreview.textContent).toBeTruthy()
  })

  it('keeps all rules manageable with empty action history (#18), clears subject_has when emptied (#02/#24), and builds batch undo from committed per-mail receipts only (#05/#21) while omitting mail.archive undo (#03/#22)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const rule = await api.createRule(
      {
        name: 'Newsletter rule',
        when: { sender: 'news@example.test', subject_has: 'Digest' },
        then: { add_tags: ['Clinic'], action: 'archive' },
      },
      'gb9-rule-clear-1',
    )
    const editRuleSpy = vi.spyOn(api, 'editRule')

    const emptyViews: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'done',
        counts: { scheduled: 0, queue: 0, done: 2, total: 2 },
        items: [
          {
            id: 'partial-batch-1',
            action_type: 'mail.trash_batch',
            params: { mail_ids: ['m-ok-1', 'm-failed-2', 'm-gone-3'] },
            action_hash: 'h-batch-1',
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Clean up 3 items',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: 'failed',
            receipt: {
              receipts: [
                { mail_id: 'm-ok-1', status: 'committed' },
                { mail_id: 'm-failed-2', status: 'failed' },
                { mail_id: 'm-gone-3', status: 'already_gone' },
              ],
            },
            owner_note: null,
            tab: 'done',
            failure_reason: '1 mail failed',
            linked_record: null,
          },
          {
            id: 'archived-1',
            action_type: 'mail.archive',
            params: { mail_id: 'm-arch-1' },
            action_hash: 'h-arch-1',
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Archive newsletter',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: 'committed',
            receipt: { provider: 'gmail' },
            owner_note: null,
            tab: 'done',
            failure_reason: null,
            linked_record: null,
          },
        ],
        next_cursor: null,
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={emptyViews} initialTab="done" />
      </ApiProvider>,
    )

    // #18 & #02/#24: Dedicated Rules & Automation section renders rule; clearing subject_has omits it from `when`.
    const rulesSection = await screen.findByTestId('outbox-rules-management')
    const ruleRow = await within(rulesSection).findByTestId(`outbox-rule-${rule.id}`)
    fireEvent.click(within(ruleRow).getByRole('button', { name: 'Tweak Rule' }))
    const subjInput = within(ruleRow).getByRole('textbox', { name: /Subject match for Newsletter rule/ })
    fireEvent.change(subjInput, { target: { value: '' } })
    fireEvent.click(within(ruleRow).getByRole('button', { name: 'Save Rule' }))
    await waitFor(() => {
      expect(editRuleSpy).toHaveBeenCalledWith(
        rule.id,
        { when: { sender: 'news@example.test' } },
        expect.any(String),
      )
    })

    // #05 & #21: Partially failed mail.trash_batch proposes undo ONLY for status==='committed' mail ('m-ok-1').
    const batchCard = await screen.findByTestId('outbox-item-partial-batch-1')
    fireEvent.click(within(batchCard).getByTestId('outbox-expand-partial-batch-1'))
    const createActionSpy = vi.spyOn(api, 'createActionProposal')
    fireEvent.click(await within(batchCard).findByTestId('outbox-undo-btn-partial-batch-1'))
    await waitFor(() => {
      expect(createActionSpy).toHaveBeenCalledWith(
        'mail.untrash_batch',
        { mail_ids: ['m-ok-1'], undoes_action_id: 'partial-batch-1' },
        'Undo batch move to Bin',
        null,
        expect.any(String),
      )
    })

    // #03 & #22: Committed mail.archive does NOT offer broken mail.label_add('INBOX') undo.
    const archCard = await screen.findByTestId('outbox-item-archived-1')
    fireEvent.click(within(archCard).getByTestId('outbox-expand-archived-1'))
    await within(archCard).findByTestId('outbox-drawer-archived-1')
    expect(within(archCard).queryByTestId('outbox-undo-btn-archived-1')).toBeNull()
  })

  it('strips 64-char hex hashes, maps machine action types to plain labels, shows Email Subject + Sender, and avoids repetitive status text (#13)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const rawHash = '93dff1379ccb4f8a12e0b6c7d8e9f011223344556677889900aabbccddeeff11'

    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'queue',
        counts: { scheduled: 0, queue: 4, done: 0, total: 4 },
        items: [
          {
            id: 'q-trash-1',
            action_type: 'mail.trash',
            params: { mail_id: 'm-1', subject: 'Promo Digest', sender: 'news@vendor.example' },
            action_hash: rawHash,
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Clean promo mail',
            expires_at: FIXED_NOW,
            about_record_id: 'm-1',
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: null,
            receipt: null,
            owner_note: null,
            tab: 'queue',
            failure_reason: null,
            linked_record: {
              id: 'm-1',
              version_id: 'v-1',
              content_hash: rawHash,
              seq: 1,
              title: 'Promo Digest',
              kept_summary: null,
              can_edit: true,
              sensitivity: 'normal',
            },
          },
          {
            id: 'q-pdf-1',
            action_type: 'pdf.file',
            params: {
              mail_id: 'm-2',
              attachment_name: 'Lab_Invoice.pdf',
              attachment_hash: rawHash,
              folder: 'Clinic/FY26-27',
              file_name: '2026-12-14_Lab_Invoice.pdf',
              naming: 'iso_date_content',
              password_protected: false,
            },
            action_hash: rawHash,
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'File lab invoice',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: null,
            receipt: null,
            owner_note: null,
            tab: 'queue',
            failure_reason: null,
            linked_record: null,
          },
          {
            id: 'q-zoho-1',
            action_type: 'zoho.file_deal',
            params: {
              deal_record_id: 'd-1',
              deal_title: 'Analyzer Renewal Q4',
              customer_name: 'Coastal Diagnostics',
              sale_amount_paise: 100000,
              vendor_cost_paise: 70000,
              gst_fees_paise: 18000,
              net_margin_paise: 12000,
              currency: 'INR',
            },
            action_hash: rawHash,
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'File Zoho deal',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: null,
            receipt: null,
            owner_note: null,
            tab: 'queue',
            failure_reason: null,
            linked_record: null,
          },
          {
            id: 'q-send-1',
            action_type: 'mail.new',
            params: {
              from_address: 'desk@clinic.example',
              to: ['accounts@vendor.example'],
              subject: 'Payment Confirmation',
              body: 'Confirmed.',
            },
            action_hash: rawHash,
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Send confirmation',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: null,
            receipt: null,
            owner_note: null,
            tab: 'queue',
            failure_reason: null,
            linked_record: null,
          },
        ],
        next_cursor: null,
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="queue" />
      </ApiProvider>,
    )

    const trashCard = await screen.findByTestId('outbox-item-q-trash-1')
    expect(trashCard.textContent).toContain('Move to Bin')
    expect(trashCard.textContent).toContain('Promo Digest')
    expect(trashCard.textContent).toContain('news@vendor.example')
    expect(within(trashCard).getByTestId('outbox-status-badge-q-trash-1').textContent).toBe('Queued to run')
    // Status badge text appears only once (no triple-repeated "Approved — waiting to run")
    expect(trashCard.textContent).not.toContain('Approved — waiting to run')
    expect((trashCard.textContent ?? '').match(/Queued to run/g)?.length).toBe(1)
    expect(trashCard.textContent).not.toContain(rawHash)
    expect(trashCard.textContent).not.toContain('Bound to')
    expect(trashCard.textContent).not.toContain('mail.trash')
    expect(trashCard.textContent).not.toContain('UTC')
    expect(trashCard.textContent).toMatch(/\b\d{1,2}:\d{2}\s?(?:AM|PM)/i)

    const pdfCard = screen.getByTestId('outbox-item-q-pdf-1')
    expect(pdfCard.textContent).toContain('File Document')
    expect(pdfCard.textContent).not.toContain('pdf.file')
    expect(pdfCard.textContent).not.toContain(rawHash)

    const zohoCard = screen.getByTestId('outbox-item-q-zoho-1')
    expect(zohoCard.textContent).toContain('File Zoho Deal')
    expect(zohoCard.textContent).toContain('Analyzer Renewal Q4')
    expect(zohoCard.textContent).toContain('Coastal Diagnostics')
    expect(zohoCard.textContent).not.toContain('zoho.file_deal')

    const sendCard = screen.getByTestId('outbox-item-q-send-1')
    expect(sendCard.textContent).toContain('Send Email')
    expect(sendCard.textContent).toContain('Payment Confirmation')
    expect(sendCard.textContent).toContain('accounts@vendor.example')
    expect(sendCard.textContent).not.toContain('mail.new')

    // Major #1: Queued row renders honest Kill Switch/Undo guidance + Edit Linked Note (NO Cancel calling refuseAction)
    expect(within(trashCard).queryByTestId('outbox-cancel-queued-q-trash-1')).toBeNull()
    expect(within(trashCard).getByTestId('outbox-queued-guidance-q-trash-1').textContent).toContain('Kill Switch')
    fireEvent.click(within(trashCard).getByTestId('outbox-edit-note-q-trash-1'))
    expect(await within(trashCard).findByTestId('outbox-drawer-q-trash-1')).toBeTruthy()
    expect(within(trashCard).getByRole('textbox', { name: 'Edit kept summary' })).toBeTruthy()
  })

  it('allows inline Edit on Scheduled rows and never calls refuseAction from Queued rows (Major #1)', async () => {
    const api = await renderOutbox(undefined, { initialTab: 'scheduled' })
    const createSpy = vi.spyOn(api, 'createActionProposal')
    const refuseSpy = vi.spyOn(api, 'refuseAction')

    const waitingCard = await screen.findByTestId('outbox-item-action-1')
    fireEvent.click(within(waitingCard).getByTestId('outbox-edit-action-action-1'))

    const editForm = await within(waitingCard).findByTestId('outbox-edit-form-action-1')
    const rationaleInput = within(editForm).getByRole('textbox', { name: 'Edit proposal rationale' })
    fireEvent.change(rationaleInput, { target: { value: 'Check supplier portal after Q4 review' } })
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        'browser.open',
        expect.any(Object),
        'Check supplier portal after Q4 review',
        expect.anything(),
        expect.stringContaining('outbox-revise-create-action-1'),
      )
      expect(refuseSpy).toHaveBeenCalledWith(
        'action-1',
        'not_now',
        'Replaced by edited proposal',
        expect.stringContaining('outbox-revise-refuse-action-1'),
      )
    })

    // Major #1: Queued rows show guidance and never invoke api.refuseAction on any button click.
    cleanup()
    const api2 = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const queuedRefuseSpy = vi.spyOn(api2, 'refuseAction')
    const queueViews: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'queue',
        counts: { scheduled: 0, queue: 1, done: 0, total: 1 },
        items: [
          {
            id: 'q-dispatched-1',
            action_type: 'mail.archive',
            params: { mail_id: 'm-9', subject: 'Monthly Statement', sender: 'billing@bank.example' },
            action_hash: 'h-q-1',
            state: 'approved',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Archive statement',
            expires_at: FIXED_NOW,
            about_record_id: null,
            created_at: FIXED_NOW,
            decided_at: FIXED_NOW,
            outcome: null,
            receipt: null,
            owner_note: null,
            tab: 'queue',
            failure_reason: null,
            linked_record: null,
          },
        ],
        next_cursor: null,
      }),
    }

    render(
      <ApiProvider api={api2}>
        <Outbox viewsApi={queueViews} initialTab="queue" />
      </ApiProvider>,
    )

    const queuedCard = await screen.findByTestId('outbox-item-q-dispatched-1')
    expect(within(queuedCard).getByTestId('outbox-queued-summary-q-dispatched-1').textContent).toContain(
      'Will archive "Monthly Statement"',
    )
    expect(within(queuedCard).getByTestId('outbox-queued-guidance-q-dispatched-1').textContent).toContain(
      'Approved and queued for execution',
    )
    for (const btn of within(queuedCard).getAllByRole('button')) {
      fireEvent.click(btn)
    }
    expect(queuedRefuseSpy).not.toHaveBeenCalled()
  })

  it('retries two-step proposal edit without duplicating createActionProposal and refreshes on partial failure (Major #2)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const origCreate = api.createActionProposal.bind(api)
    const origRefuse = api.refuseAction.bind(api)
    const createSpy = vi.spyOn(api, 'createActionProposal').mockImplementation(origCreate)
    let refuseAttempt = 0
    const refuseSpy = vi.spyOn(api, 'refuseAction').mockImplementation(async (...args) => {
      refuseAttempt += 1
      if (refuseAttempt === 1) {
        throw new Error('temporary network blip')
      }
      return origRefuse(...args)
    })

    const getOutboxMock = vi.fn().mockResolvedValue({
      tab: 'scheduled' as const,
      counts: { scheduled: 1, queue: 0, done: 0, total: 1 },
      items: [
        {
          id: 'action-1',
          action_type: 'browser.open' as const,
          params: { url: 'https://portal.example' },
          action_hash: 'h-act-1',
          state: 'pending' as const,
          origin: 'owner' as const,
          on_behalf_of: null,
          rationale: 'Initial rationale',
          expires_at: FIXED_NOW,
          about_record_id: null,
          created_at: FIXED_NOW,
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
          tab: 'scheduled' as const,
          failure_reason: null,
          linked_record: null,
        },
      ],
      next_cursor: null,
    })
    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: getOutboxMock,
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" />
      </ApiProvider>,
    )

    const card = await screen.findByTestId('outbox-item-action-1')
    fireEvent.click(within(card).getByTestId('outbox-edit-action-action-1'))
    const form = await within(card).findByTestId('outbox-edit-form-action-1')
    fireEvent.change(within(form).getByRole('textbox', { name: 'Edit proposal rationale' }), {
      target: { value: 'Updated rationale once' },
    })

    const initialFetches = getOutboxMock.mock.calls.length
    // First attempt: create succeeds, refuse fails -> must refresh and show partial-failure alert.
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }))
    await waitFor(() => {
      expect(card.textContent).toContain('Updated proposal was created, but retiring the previous proposal failed')
    })
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(refuseSpy).toHaveBeenCalledTimes(1)
    expect(getOutboxMock.mock.calls.length).toBeGreaterThan(initialFetches)

    // Close and reopen edit form after partial failure, then retry:
    // inputs are locked and button shows "Retry removing old proposal" (CodeRabbit #8);
    // must STILL NOT re-invoke createActionProposal (Qodo #2); only retries refuseAction.
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(card).getByTestId('outbox-edit-action-action-1'))
    const reopenedForm = await within(card).findByTestId('outbox-edit-form-action-1')
    expect((within(reopenedForm).getByRole('textbox', { name: 'Edit proposal rationale' }) as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(within(reopenedForm).getByRole('button', { name: 'Retry removing old proposal' }))
    await waitFor(() => {
      expect(refuseSpy).toHaveBeenCalledTimes(2)
    })
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  it('hides Edit button/form for non-generic action types mail.unspam and zoho.file_deal (Major #3)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'scheduled',
        counts: { scheduled: 2, queue: 0, done: 0, total: 2 },
        items: [
          {
            id: 'pend-unspam-1',
            action_type: 'mail.unspam',
            params: { gmail_id: 'g-1', subject_preview: 'Lab Report Ready', sender: 'lab@clinic.example' },
            action_hash: 'h-unspam-1',
            state: 'pending',
            origin: 'rule',
            on_behalf_of: null,
            rationale: 'Rescue legitimate lab email from Spam',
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
          {
            id: 'pend-zoho-1',
            action_type: 'zoho.file_deal',
            params: {
              deal_record_id: 'd-1',
              deal_title: 'Equipment Supply Deal',
              customer_name: 'Harbor Health',
              sale_amount_paise: 50000,
              vendor_cost_paise: 30000,
              gst_fees_paise: 9000,
              net_margin_paise: 11000,
              currency: 'INR',
            },
            action_hash: 'h-zoho-1',
            state: 'pending',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'File reseller deal to Zoho',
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
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" />
      </ApiProvider>,
    )

    const unspamCard = await screen.findByTestId('outbox-item-pend-unspam-1')
    expect(within(unspamCard).getByTestId('outbox-approve-action-pend-unspam-1')).toBeTruthy()
    expect(within(unspamCard).getByTestId('outbox-refuse-action-pend-unspam-1')).toBeTruthy()
    expect(within(unspamCard).queryByTestId('outbox-edit-action-pend-unspam-1')).toBeNull()

    const zohoCard = screen.getByTestId('outbox-item-pend-zoho-1')
    expect(within(zohoCard).getByTestId('outbox-approve-action-pend-zoho-1')).toBeTruthy()
    expect(within(zohoCard).getByTestId('outbox-refuse-action-pend-zoho-1')).toBeTruthy()
    expect(within(zohoCard).queryByTestId('outbox-edit-action-pend-zoho-1')).toBeNull()
  })

  it('resolves referenced UUIDv7 mail_id via getRecord without full-mailbox scan and preserves after_action_id (Major #4, Qodo #4)', async () => {
    const mailUuid = '01941234-5678-7abc-8def-0123456789ab'
    const afterUuid = '01941234-5678-7abc-8def-999999999999'
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const querySpy = vi.spyOn(api, 'queryRecords')
    const origGetRecord = api.getRecord.bind(api)
    const getRecordSpy = vi.spyOn(api, 'getRecord').mockImplementation(async (id) => {
      if (id === mailUuid) {
        return {
          id: mailUuid,
          kind: 'mail',
          current: {
            id: `${mailUuid}-v1`,
            record_id: mailUuid,
            seq: 1,
            parent_version_id: null,
            fields: {
              title: 'Quarterly Lab Statement',
              sender: 'billing@lab.example',
            },
            body: 'Synthetic statement body',
            trashed: false,
            content_hash: 'h-mail-uuid',
            created_at: FIXED_NOW,
            created_by: 'system',
            source: 'create',
          },
        }
      }
      return origGetRecord(id)
    })

    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'scheduled',
        counts: { scheduled: 1, queue: 0, done: 0, total: 1 },
        items: [
          {
            id: 'pend-trash-uuid-1',
            action_type: 'mail.trash',
            params: { mail_id: mailUuid, after_action_id: afterUuid },
            action_hash: '93dff1379ccb4f8a12e0b6c7d8e9f011223344556677889900aabbccddeeff11',
            state: 'pending',
            origin: 'rule',
            on_behalf_of: null,
            rationale: 'Move filed statement to Bin',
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
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" />
      </ApiProvider>,
    )

    const preview = await screen.findByTestId('outbox-action-preview-pend-trash-uuid-1')
    await waitFor(() => {
      expect(preview.textContent).toContain('Quarterly Lab Statement')
      expect(preview.textContent).toContain('billing@lab.example')
    })
    expect(preview.textContent).toContain('Waits for the linked filing action to finish first')
    expect(preview.textContent).not.toContain(mailUuid)
    expect(preview.textContent).not.toContain(afterUuid)
    expect(getRecordSpy).toHaveBeenCalledWith(mailUuid)
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('masks PHI/vault linked_record sensitivity even when mailById is absent (Minor #5) and preserves draft edits across background refreshes (Minor #6)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    api.queryRecords = vi.fn().mockResolvedValue({ rows: [], next_cursor: null })

    const makeOutbox = () => ({
      tab: 'scheduled' as const,
      counts: { scheduled: 2, queue: 0, done: 0, total: 2 },
      items: [
        {
          id: 'phi-action-1',
          action_type: 'mail.archive' as const,
          params: { mail_id: 'm-phi-1', subject: 'SECRET-PHI-SUBJECT-DO-NOT-SHOW', sender: 'patient@clinic.example' },
          action_hash: 'h-phi-1',
          state: 'pending' as const,
          origin: 'owner' as const,
          on_behalf_of: null,
          rationale: 'Archive held item',
          expires_at: FIXED_NOW,
          about_record_id: 'm-phi-1',
          created_at: FIXED_NOW,
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
          tab: 'scheduled' as const,
          failure_reason: null,
          linked_record: {
            id: 'm-phi-1',
            version_id: 'v-1',
            content_hash: 'h-rec-phi',
            seq: 1,
            title: 'SECRET-PHI-SUBJECT-DO-NOT-SHOW',
            kept_summary: null,
            can_edit: false,
            sensitivity: 'phi',
          },
        },
        {
          id: 'draft-keep-1',
          action_type: 'mail.new' as const,
          params: {
            from_address: 'desk@clinic.example',
            to: ['vendor@example.test'],
            subject: 'Original Subject',
            body: 'Original body',
          },
          action_hash: 'h-draft-1',
          state: 'pending' as const,
          origin: 'owner' as const,
          on_behalf_of: null,
          rationale: 'Original rationale',
          expires_at: FIXED_NOW,
          about_record_id: null,
          created_at: FIXED_NOW,
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
          tab: 'scheduled' as const,
          failure_reason: null,
          linked_record: null,
        },
      ],
      next_cursor: null,
    })

    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockImplementation(() => Promise.resolve(makeOutbox())),
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" refreshTick={0} />
      </ApiProvider>,
    )

    // Minor #5: PHI linked_record is masked as "Held: possible patient mail" with zero subject leak.
    const phiCard = await screen.findByTestId('outbox-item-phi-action-1')
    expect(phiCard.textContent).toContain('Held: possible patient mail')
    expect(phiCard.textContent).not.toContain('SECRET-PHI-SUBJECT-DO-NOT-SHOW')

    // Minor #6: Open edit form, type in-progress draft, trigger background refreshTick -> input must NOT reset!
    const draftCard = screen.getByTestId('outbox-item-draft-keep-1')
    fireEvent.click(within(draftCard).getByTestId('outbox-edit-action-draft-keep-1'))
    const form = await within(draftCard).findByTestId('outbox-edit-form-draft-keep-1')
    const rationaleInput = within(form).getByRole('textbox', { name: 'Edit proposal rationale' }) as HTMLInputElement
    fireEvent.change(rationaleInput, { target: { value: 'My unsaved edit in progress' } })
    expect(rationaleInput.value).toBe('My unsaved edit in progress')

    rerender(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" refreshTick={1} />
      </ApiProvider>,
    )
    await waitFor(() => expect(viewsApi.getOutbox).toHaveBeenCalledTimes(2))
    expect(rationaleInput.value).toBe('My unsaved edit in progress')

    // Qodo #5: Saving an outgoing draft preserves bodyDraft verbatim (no .trim()).
    const createSpy = vi.spyOn(api, 'createActionProposal')
    vi.spyOn(api, 'refuseAction').mockResolvedValue({} as never)
    const bodyInput = within(form).getByRole('textbox', { name: 'Edit draft message' }) as HTMLTextAreaElement
    const verbatimBody = '  Hello team,\n\nLine with trailing spaces  \n'
    fireEvent.change(bodyInput, { target: { value: verbatimBody } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }))
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        'mail.new',
        expect.objectContaining({ body: verbatimBody }),
        'My unsaved edit in progress',
        null,
        expect.any(String),
      )
    })
  })

  it('includes attachment_name with email subject for pdf.file (#6), validates empty mail.new subject/body (#7), and hides Edit on chained prerequisite actions (#9)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const createSpy = vi.spyOn(api, 'createActionProposal')

    const viewsApi: NonNullable<OutboxProps['viewsApi']> = {
      getLifeMap: vi.fn(),
      getLifeMapHistory: vi.fn(),
      getOutbox: vi.fn().mockResolvedValue({
        tab: 'scheduled',
        counts: { scheduled: 3, queue: 0, done: 0, total: 3 },
        items: [
          {
            id: 'pdf-prereq-1',
            action_type: 'pdf.file',
            params: {
              mail_id: 'm-pdf-1',
              subject: 'Quarterly Lab Results',
              attachment_name: 'Lab_Invoice.pdf',
              folder: 'Clinic/FY26-27',
              file_name: '2026-12-14_Lab_Invoice.pdf',
              naming: 'iso_date_content',
              password_protected: false,
            },
            action_hash: 'h-pdf-prereq',
            state: 'pending',
            origin: 'rule',
            on_behalf_of: null,
            rationale: 'File lab invoice before cleanup',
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
          {
            id: 'trash-dependent-1',
            action_type: 'mail.trash',
            params: { mail_id: 'm-pdf-1', after_action_id: 'pdf-prereq-1', subject: 'Quarterly Lab Results' },
            action_hash: 'h-trash-dep',
            state: 'pending',
            origin: 'rule',
            on_behalf_of: null,
            rationale: 'Move email to Bin after PDF is filed',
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
          {
            id: 'mail-validate-1',
            action_type: 'mail.new',
            params: {
              from_address: 'desk@clinic.example',
              to: ['vendor@example.test'],
              subject: 'Initial Subject',
              body: 'Initial Body',
            },
            action_hash: 'h-mail-val',
            state: 'pending',
            origin: 'owner',
            on_behalf_of: null,
            rationale: 'Send vendor update',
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
      }),
    }

    render(
      <ApiProvider api={api}>
        <Outbox viewsApi={viewsApi} initialTab="scheduled" />
      </ApiProvider>,
    )

    // #6: pdf.file shows attachment_name alongside resolved email subject
    const pdfCard = await screen.findByTestId('outbox-item-pdf-prereq-1')
    expect(pdfCard.textContent).toContain('Lab_Invoice.pdf — Quarterly Lab Results')

    // #9: pdf-prereq-1 is referenced by trash-dependent-1's after_action_id -> Edit button is hidden
    expect(within(pdfCard).queryByTestId('outbox-edit-action-pdf-prereq-1')).toBeNull()
    const depCard = screen.getByTestId('outbox-item-trash-dependent-1')
    expect(within(depCard).getByTestId('outbox-edit-action-trash-dependent-1')).toBeTruthy()

    // #7: Clearing subject or body on mail.new triggers inline validation error instead of silently saving old text
    const mailCard = screen.getByTestId('outbox-item-mail-validate-1')
    fireEvent.click(within(mailCard).getByTestId('outbox-edit-action-mail-validate-1'))
    const form = await within(mailCard).findByTestId('outbox-edit-form-mail-validate-1')
    const subjectInput = within(form).getByRole('textbox', { name: 'Edit draft subject' })
    const bodyInput = within(form).getByRole('textbox', { name: 'Edit draft message' })

    fireEvent.change(subjectInput, { target: { value: '   ' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }))
    expect(mailCard.textContent).toContain('Subject cannot be empty.')
    expect(createSpy).not.toHaveBeenCalled()

    fireEvent.change(subjectInput, { target: { value: 'Valid Subject' } })
    fireEvent.change(bodyInput, { target: { value: '   ' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }))
    expect(mailCard.textContent).toContain('Message body cannot be empty.')
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('opens RecordActionPanel from Outbox rows with a linked record while keeping inline controls intact', async () => {
    let linkedMailId = ''
    let actionId = ''

    await renderOutbox(
      async (api) => {
        const prop = await api.createProposal(
          {
            origin: 'rule',
            rationale: 'Seed linked mail for Outbox Action Panel test',
            items: [
              {
                record_id: null,
                kind: 'mail',
                base_version_id: null,
                set: {
                  title: 'Synthetic Supplier Quote #99',
                  sender: 'quotes@synthetic-supply.test',
                  workspace_tags: ['Clinic'],
                },
              },
            ],
          },
          'outbox-panel-seed-mail-1',
        )
        const [ver] = await api.approveProposal(prop.id, [prop.items[0]!.content_hash], 'outbox-panel-seed-approve-1')
        linkedMailId = ver!.record_id

        const act = await api.createActionProposal(
          'mail.archive',
          { mail_id: linkedMailId },
          'Archive supplier quote after review',
          linkedMailId,
          'outbox-panel-seed-act-1',
        )
        actionId = act.id
      },
      { initialTab: 'scheduled' },
    )

    const card = await screen.findByTestId(`outbox-item-${actionId}`)
    // Workspace and email action pills consume CSS custom properties
    const wsPill = await within(card).findByText('Clinic')
    expect(wsPill.getAttribute('style') ?? '').toContain('--pill-ws-clinic-bg')
    const actionPill = within(card).getByText('Archive')
    expect(actionPill.getAttribute('style') ?? '').toContain('--pill-email-bg')

    // Inline Approve & Cancel/Refuse controls remain intact
    expect(within(card).getByTestId(`outbox-approve-action-${actionId}`)).toBeTruthy()
    expect(within(card).getByTestId(`outbox-refuse-action-${actionId}`)).toBeTruthy()

    // Clicking "Open Action Panel" opens RecordActionPanel for the linked record
    const openBtn = within(card).getByTestId(`outbox-open-panel-${actionId}`)
    expect(openBtn.textContent).toBe('Open Action Panel')
    fireEvent.click(openBtn)

    const panel = await screen.findByTestId('unified-action-panel')
    expect(panel.textContent).toContain('Synthetic Supplier Quote #99')
    expect(panel.textContent).toContain('quotes@synthetic-supply.test')
    expect(within(panel).getByRole('button', { name: /Do it!/i })).toBeTruthy()
  })
})



