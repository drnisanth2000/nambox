// @vitest-environment jsdom
// E3 acceptance (#76): Approval cards screen for content proposals and outside action proposals.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import type { ActionProposal, ActionType, NamBoxApi } from '../../api/contract'
import { ApiError } from '../../api/errors'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { ACTION_LABELS, Approvals } from './Approvals'

const CLOCK_ISO = '2026-12-14T09:00:00Z'

function makeAction(
  id: string,
  action_type: ActionType,
  params: Record<string, unknown>,
  rationale = `Proposed ${action_type}`,
): ActionProposal {
  return {
    id,
    action_type,
    params,
    action_hash: `hash-${id}-exact`,
    state: 'pending',
    origin: 'agent',
    on_behalf_of: 'triage.assistant',
    rationale,
    expires_at: '2026-12-15T09:00:00Z',
    about_record_id: 'mail-1',
    created_at: CLOCK_ISO,
    decided_at: null,
    outcome: null,
    receipt: null,
    owner_note: null,
  }
}

async function renderApprovals(
  prepare?: (api: StandInApi) => Promise<void>,
  wrap?: (api: StandInApi) => NamBoxApi,
) {
  const api = await StandInApi.create({ clock: fixedClock(CLOCK_ISO) })
  if (prepare) await prepare(api)
  const usedApi = wrap ? wrap(api) : api
  render(
    <ApiProvider api={usedApi}>
      <Approvals />
    </ApiProvider>,
  )
  await screen.findByRole('heading', { name: 'Approvals' })
  return { api, usedApi }
}

afterEach(cleanup)

describe('Approvals', () => {
  it('passes the exact shown content_hash array to approveProposal', async () => {
    const approveSpy = vi.fn()
    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'approveProposal') {
          return async (id: string, hashes: string[], key: string) => {
            approveSpy(id, hashes, key)
            return target.approveProposal(id, hashes, key)
          }
        }
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const card = await screen.findByTestId('proposal-card-proposal-3')
    const shownHashes = Array.from(card.querySelectorAll('code')).map((el) => el.textContent)
    expect(shownHashes).toHaveLength(3)

    fireEvent.click(within(card).getByRole('button', { name: 'Approve all 3' }))

    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1))
    expect(approveSpy.mock.calls[0]?.[0]).toBe('proposal-3')
    expect(approveSpy.mock.calls[0]?.[1]).toEqual(shownHashes)
    await waitFor(() => expect(screen.queryByTestId('proposal-card-proposal-3')).toBeNull())
  })

  it('passes the exact shown action_hash to approveAction', async () => {
    const approveSpy = vi.fn()
    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'approveAction') {
          return async (id: string, hash: string, key: string) => {
            approveSpy(id, hash, key)
            return target.approveAction(id, hash, key)
          }
        }
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const card = await screen.findByTestId('action-card-action-1')
    const shownHash = card.querySelector('code')?.textContent
    expect(shownHash).toBeTruthy()

    fireEvent.click(within(card).getByRole('button', { name: 'Approve' }))

    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1))
    expect(approveSpy.mock.calls[0]?.[0]).toBe('action-1')
    expect(approveSpy.mock.calls[0]?.[1]).toBe(shownHash)
    await waitFor(() => expect(screen.queryByTestId('action-card-action-1')).toBeNull())
  })

  it('renders every ActionType in contract.ts cleanly', async () => {
    const allActions: ActionProposal[] = [
      makeAction('a-reply', 'mail.reply', { mail_id: 'mail-1', from_address: 'me@example.test', to: ['a@example.test'], subject: 'Re: Hi', body: 'Hello' }),
      makeAction('a-new', 'mail.new', { from_address: 'me@example.test', to: ['a@example.test'], cc: ['b@example.test'], subject: 'New', body: 'Body' }),
      makeAction('a-fwd', 'mail.forward', { mail_id: 'mail-1', from_address: 'me@example.test', to: ['a@example.test'], body: 'FYI' }),
      makeAction('a-arch', 'mail.archive', { mail_id: 'mail-1' }),
      makeAction('a-ladd', 'mail.label_add', { mail_id: 'mail-1', label: 'Company' }),
      makeAction('a-lrem', 'mail.label_remove', { mail_id: 'mail-1', label: 'Clinic' }),
      makeAction('a-read', 'mail.mark_read', { mail_id: 'mail-1' }),
      makeAction('a-unread', 'mail.mark_unread', { mail_id: 'mail-1' }),
      makeAction('a-draft', 'mail.save_draft', { mail_id: null, from_address: 'me@example.test', to: ['a@example.test'], subject: 'Draft', body: 'Draft text' }),
      makeAction('a-trash', 'mail.trash', { mail_id: 'mail-1' }),
      makeAction('a-del', 'mail.delete_forever', { mail_id: 'mail-1', after_action_id: 'a-pdf' }),
      makeAction('a-tbatch', 'mail.trash_batch', { mail_ids: ['mail-1', 'mail-2'] }),
      makeAction('a-unspam', 'mail.unspam', { mail_id: 'mail-1' }),
      makeAction('a-unsub', 'mail.unsubscribe', {
        mail_id: 'mail-1',
        target_domain: 'promo.example',
        from_address: 'me@example.test',
        create_mute_rule: true,
      }),
      makeAction('a-ubatch', 'mail.untrash_batch', { mail_ids: ['mail-1', 'mail-2'], undoes_action_id: 'a-tbatch' }),
      makeAction('a-pdf', 'pdf.file', { mail_id: 'mail-1', attachment_name: 'bill.pdf', attachment_hash: 'sha-pdf', folder: 'Finance/Invoices', naming: 'iso_date_content', file_name: '2026-11-30_bill.pdf', password_protected: false }),
      makeAction('a-clean', 'file.cleanup', { folder: 'Finance/Invoices', files: [{ path: 'Finance/Invoices/2023-04-01_old.pdf', filed_by_action_id: 'a-old' }] }),
      makeAction('a-hand', 'agent.handoff', { filed_action_id: 'a-pdf', document: 'bank_statement' }),
      makeAction('a-zoho', 'zoho.file_deal', {
        deal_record_id: '01950000-0000-7000-8000-000000000447',
        customer_name: 'Apex Diagnostics',
        sale_amount_paise: 1250000,
        vendor_cost_paise: 900000,
        gst_fees_paise: 50000,
        net_margin_paise: 300000,
        currency: 'INR',
        invoice_number: 'INV-4471',
        phone_context_note: 'Confirmed via phone call',
      }),
      makeAction('a-docexp', 'doc.export_gdrive', {
        source_record_id: '01950000-0000-7000-8000-000000000448',
        title: 'Workshop Notes',
        format: 'google_doc',
        folder: 'NamBox/Inbox-Drop/Exports',
        file_name: 'Workshop Notes.gdoc',
        markdown_body: '# Workshop Notes\n\nSynthetic text.',
        suggested_category: 'Education',
      }),
      makeAction('a-mcp-cap', 'mcp.capture', {
        title: 'Synthetic MCP note',
        text: 'Captured via MCP client',
        workspace: 'Personal',
        mcp_client_id: '01950000-0000-7000-8000-000000000501',
        mcp_client_name: 'Claude Desktop',
      }),
      makeAction('a-mcp-task', 'mcp.task', {
        title: 'Synthetic MCP task',
        notes: 'Follow up next week',
        workspace: 'Personal',
        mcp_client_id: '01950000-0000-7000-8000-000000000501',
        mcp_client_name: 'Claude Desktop',
      }),
      makeAction('a-mcp-draft', 'mcp.reply_draft', {
        mail_id: '01950000-0000-7000-8000-000000000502',
        subject: 'Re: Synthetic thread',
        body: 'Thanks for the update.',
        workspace: 'Personal',
        mcp_client_id: '01950000-0000-7000-8000-000000000501',
        mcp_client_name: 'Claude Desktop',
      }),
      makeAction('a-ctx-diff', 'context.update_diff', {
        target_kind: 'department',
        workspace_key: 'company',
        department_key: 'accounts',
        title: 'Accounts & GST',
        before_text: 'Monthly invoices',
        after_text: 'Monthly invoices and quarterly TDS',
        added_lines: ['Monthly invoices and quarterly TDS'],
        removed_lines: ['Monthly invoices'],
        rationale: 'Added quarterly TDS tracking',
      }),
      makeAction('a-creator-prod', 'creator.approve_production', {
        episode_id: '01950000-0000-7000-8000-000000000601',
        episode_code: 'EP001',
        title: '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
        pillar: 'ai_in_healthcare',
        visual_theme: 'vox_paper',
        folder_path: '02_active_episodes/EP001_3-practical-ways-busy-doctors-can-use-ai-today-without-risking-patient-privacy',
        scene_count: 8,
        total_duration_seconds: 480,
        avatar_screen_ratio: 0.36,
        estimated_heygen_credits: 57.6,
        max_credits_per_episode: 85,
        citation_check_passed: true,
        verified_citations: 3,
        is_brand_deal: false,
        disclosure_attached: false,
        contains_synthetic_media: true,
        sgi_disclosure_attached: true,
        affiliate_count: 2,
        course_or_book_module: 'AI Workflow Mastery for Busy Doctors #1',
        storyboard_sha256: 'a'.repeat(64),
        docx_sha256: 'b'.repeat(64),
        target_platforms: ['youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'],
      }),
      makeAction('a-creator-pub', 'creator.publish_episode', {
        episode_id: '01950000-0000-7000-8000-000000000601',
        episode_code: 'EP001',
        title: '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
        folder_path: '02_active_episodes/EP001_3-practical-ways-busy-doctors-can-use-ai-today-without-risking-patient-privacy',
        archive_path: '99_archive/2027/EP001_3-practical-ways-busy-doctors-can-use-ai-today-without-risking-patient-privacy',
        youtube_mp4_sha256: 'c'.repeat(64),
        social_posts_sha256: 'd'.repeat(64),
        astro_mdx_sha256: 'e'.repeat(64),
        shorts_count: 2,
        carousel_slides_count: 7,
        thumbnail_variants_count: 3,
        contains_synthetic_media: true,
        sgi_disclosure_attached: true,
        is_brand_deal: false,
        disclosure_attached: false,
        target_platforms: ['youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'],
      }),
      makeAction('a-open', 'browser.open', { url: '[LINK]' }),
      makeAction('a-send', 'email.send', { to: '[RECIPIENT]', subject: 'Legacy', body: '[TEXT]' }),
      makeAction('a-copy', 'archive.copy', { record_id: 'matter-1', destination: '[ARCHIVE]' }),
      makeAction('a-tmove', 'trash.move', { destination: 'Gmail Trash' }),
    ]

    expect(allActions.map((a) => a.action_type).sort()).toEqual(Object.keys(ACTION_LABELS).sort())

    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'listActionProposals') return async () => allActions
        if (prop === 'listProposals') return async () => []
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    for (const action of allActions) {
      const card = await screen.findByTestId(`action-card-${action.id}`)
      expect(card.textContent).toContain(ACTION_LABELS[action.action_type])
      expect(card.textContent).toContain(action.action_hash)
    }

    const unsubCard = screen.getByTestId('action-card-a-unsub')
    expect(unsubCard.textContent).toContain('promo.example')
    expect(unsubCard.textContent).toContain('me@example.test')
    expect(unsubCard.textContent).toContain('Create local mute rule')

    const zohoCard = screen.getByTestId('action-card-a-zoho')
    expect(zohoCard.textContent).toContain('Apex Diagnostics')
    expect(zohoCard.textContent).toContain('₹12,500.00')
    expect(zohoCard.textContent).toContain('₹9,000.00')
    expect(zohoCard.textContent).toContain('₹500.00')
    expect(zohoCard.textContent).toContain('₹3,000.00')
    expect(zohoCard.textContent).toContain('INV-4471')
    expect(zohoCard.textContent).toContain('Confirmed via phone call')

    const ctxDiffCard = screen.getByTestId('action-card-a-ctx-diff')
    expect(ctxDiffCard.textContent).toContain('Department: company / accounts')
    expect(ctxDiffCard.textContent).toContain('Accounts & GST')
    expect(ctxDiffCard.textContent).toContain('- Monthly invoices')
    expect(ctxDiffCard.textContent).toContain('+ Monthly invoices and quarterly TDS')
    expect(ctxDiffCard.textContent).toContain('Approved context diffs apply from Settings.')
  })

  it('distinguishes Trash (recoverable) from Delete forever (permanent, never batched)', async () => {
    const actions = [
      makeAction('a-trash', 'mail.trash', { mail_id: 'mail-1' }),
      makeAction('a-tbatch', 'mail.trash_batch', { mail_ids: ['mail-2', 'mail-3'] }),
      makeAction('a-del', 'mail.delete_forever', { mail_id: 'mail-1' }),
    ]

    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'listActionProposals') return async () => actions
        if (prop === 'listProposals') return async () => []
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const trashCard = await screen.findByTestId('action-card-a-trash')
    expect(trashCard.textContent).toMatch(/Recoverable in Gmail Trash/i)

    const batchTrashCard = screen.getByTestId('action-card-a-tbatch')
    expect(batchTrashCard.textContent).toMatch(/Recoverable in Gmail Trash/i)

    const deleteCard = screen.getByTestId('action-card-a-del')
    expect(deleteCard.textContent).toMatch(/Permanent/i)
    expect(deleteCard.textContent).toMatch(/cannot be undone/i)
    expect(deleteCard.textContent).toMatch(/Not recoverable/i)
    // Never any batch control on delete_forever
    expect(within(deleteCard).queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /approve all|select all|batch/i })).toBeNull()
  })

  it('shows send-as warning and blocks approval when from_address is missing or unverified', async () => {
    const actions = [
      makeAction('a-missing', 'mail.reply', { mail_id: 'mail-1', from_address: '', to: ['a@example.test'], subject: 'Re: Hi', body: 'Hello' }),
      makeAction('a-unverified', 'mail.new', { from_address: 'clinic@example.test', send_as_verified: false, to: ['a@example.test'], subject: 'Hi', body: 'Hello' }),
      makeAction('a-ok', 'mail.reply', { mail_id: 'mail-1', from_address: 'me@example.test', send_as_verified: true, to: ['a@example.test'], subject: 'Re: Ok', body: 'Hello' }),
    ]

    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'listActionProposals') return async () => actions
        if (prop === 'listProposals') return async () => []
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const missingCard = await screen.findByTestId('action-card-a-missing')
    expect(within(missingCard).getByTestId('send-as-warning')).toBeTruthy()
    expect((within(missingCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)

    const unverifiedCard = screen.getByTestId('action-card-a-unverified')
    expect(within(unverifiedCard).getByTestId('send-as-warning')).toBeTruthy()
    expect((within(unverifiedCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)

    const okCard = screen.getByTestId('action-card-a-ok')
    expect(within(okCard).queryByTestId('send-as-warning')).toBeNull()
    expect((within(okCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows target folder and path for plain PDF, and "date set after unlock" for password-protected PDF', async () => {
    const actions = [
      makeAction('a-pdf-plain', 'pdf.file', {
        mail_id: 'mail-1',
        attachment_name: 'statement.pdf',
        attachment_hash: 'sha-plain',
        folder: 'Finance/Statements',
        naming: 'iso_date_content',
        file_name: '2026-11-30_axis_statement.pdf',
        password_protected: false,
      }),
      makeAction('a-pdf-locked', 'pdf.file', {
        mail_id: 'mail-2',
        attachment_name: 'locked.pdf',
        attachment_hash: 'sha-locked',
        folder: 'Finance/Statements',
        naming: 'iso_date_content',
        file_name: null,
        password_protected: true,
      }),
    ]

    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'listActionProposals') return async () => actions
        if (prop === 'listProposals') return async () => []
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const plainCard = await screen.findByTestId('action-card-a-pdf-plain')
    expect(plainCard.textContent).toContain('Finance/Statements')
    expect(plainCard.textContent).toContain('Finance/Statements/2026-11-30_axis_statement.pdf')
    expect(plainCard.textContent).not.toContain('date set after unlock')

    const lockedCard = screen.getByTestId('action-card-a-pdf-locked')
    expect(lockedCard.textContent).toContain('Finance/Statements')
    expect(lockedCard.textContent).toContain('date set after unlock')
  })

  it('supports refusing both content proposals and action proposals with reason and note', async () => {
    const { api } = await renderApprovals()

    const propCard = await screen.findByTestId('proposal-card-proposal-1')
    fireEvent.click(within(propCard).getByRole('button', { name: 'Refuse' }))
    fireEvent.click(within(propCard).getByLabelText('Wrong'))
    fireEvent.change(within(propCard).getByLabelText('Note (optional)'), { target: { value: 'Not sent yet' } })
    fireEvent.click(within(propCard).getByRole('button', { name: 'Confirm refusal' }))

    await waitFor(() => expect(screen.queryByTestId('proposal-card-proposal-1')).toBeNull())
    const allProposals = await api.listProposals({ include: 'all' })
    const refusedProp = allProposals.find((p) => p.id === 'proposal-1')
    expect(refusedProp?.state).toBe('refused')
    expect(refusedProp?.owner_note).toBe('Not sent yet')

    const actCard = screen.getByTestId('action-card-action-1')
    fireEvent.click(within(actCard).getByRole('button', { name: 'Refuse' }))
    fireEvent.click(within(actCard).getByLabelText('Not now'))
    fireEvent.change(within(actCard).getByLabelText('Note (optional)'), { target: { value: 'Later this week' } })
    fireEvent.click(within(actCard).getByRole('button', { name: 'Confirm refusal' }))

    await waitFor(() => expect(screen.queryByTestId('action-card-action-1')).toBeNull())
    const allActions = await api.listActionProposals({ include: 'all' })
    const refusedAct = allActions.find((a) => a.id === 'action-1')
    expect(refusedAct?.state).toBe('refused')
    expect(refusedAct?.owner_note).toBe('Later this week')
  })

  it('respects the kill switch: blocks action approvals while keeping refusals and content approvals working', async () => {
    await renderApprovals(async (api) => {
      await api.setKillSwitch(true, 'ks-on-1')
    })

    expect(await screen.findByTestId('kill-switch-banner')).toBeTruthy()

    const actCard = await screen.findByTestId('action-card-action-1')
    expect((within(actCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(actCard).getByRole('button', { name: 'Refuse' }) as HTMLButtonElement).disabled).toBe(false)

    const propCard = screen.getByTestId('proposal-card-proposal-1')
    expect((within(propCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('surfaces 409 conflict errors cleanly on the card', async () => {
    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'approveProposal') {
          return async () => {
            throw new ApiError(409, 'record_moved', 'This record has a newer version')
          }
        }
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const propCard = await screen.findByTestId('proposal-card-proposal-1')
    fireEvent.click(within(propCard).getByRole('button', { name: 'Approve' }))

    const alert = await within(propCard).findByRole('alert')
    expect(alert.textContent).toMatch(/Conflict/i)
  })

  it('shows human-readable email subject and sender on delete/trash cards and hides raw agent ids', async () => {
    const actions = [
      makeAction('a-del-named', 'mail.delete_forever', { mail_id: 'mail-1' }),
      makeAction('a-batch-named', 'mail.trash_batch', { mail_ids: ['mail-2', 'mail-3'] }),
    ]

    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'listActionProposals') return async () => actions
        if (prop === 'listProposals') return async () => []
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const deleteCard = await screen.findByTestId('action-card-a-del-named')
    await waitFor(() => {
      expect(deleteCard.textContent).toContain('Invoice for November')
      expect(deleteCard.textContent).toContain('billing@vendor.example.test')
    })
    expect(deleteCard.textContent).not.toContain('triage.assistant')

    const batchCard = screen.getByTestId('action-card-a-batch-named')
    expect(batchCard.textContent).toContain('Timetable change')
    expect(batchCard.textContent).toContain('Weekly newsletter')
  })

  it('fails closed and disables Approve when kill switch fails to load', async () => {
    await renderApprovals(undefined, (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'getKillSwitch') return async () => { throw new Error('network down') }
        return typeof v === 'function' ? v.bind(target) : v
      },
    }))

    const actCard = await screen.findByTestId('action-card-action-1')
    expect((within(actCard).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/kill switch/i)
  })
})
