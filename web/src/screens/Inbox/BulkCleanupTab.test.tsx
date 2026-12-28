// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { BulkCleanupGroup } from '../../api/wave3'
import { BulkCleanupTab } from './BulkCleanupTab'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeSampleGroups(): BulkCleanupGroup[] {
  return [
    {
      sender: 'Promo Deals <deals@promo.example>',
      sender_domain: 'promo.example',
      count: 2,
      items: [
        {
          id: 'mail-1',
          title: '50% off weekend sale',
          sender: 'Promo Deals <deals@promo.example>',
          sender_domain: 'promo.example',
          received_at: '2026-12-28T08:00:00Z',
          proposed_disposition: 'bin',
          confidence: 0.94,
          has_attachments: false,
          trusted_sender: false,
        },
        {
          id: 'mail-2',
          title: 'Invoice catalog attached',
          sender: 'Promo Deals <deals@promo.example>',
          sender_domain: 'promo.example',
          received_at: '2026-12-28T09:00:00Z',
          proposed_disposition: 'unsubscribe',
          confidence: 0.65,
          has_attachments: true,
          trusted_sender: true,
        },
      ],
    },
    {
      sender: 'Digest Bot <digest@news.example>',
      sender_domain: 'news.example',
      count: 1,
      items: [
        {
          id: 'mail-3',
          title: 'Daily digest roundup',
          sender: 'Digest Bot <digest@news.example>',
          sender_domain: 'news.example',
          received_at: '2026-12-28T10:00:00Z',
          proposed_disposition: 'spam',
          confidence: 0.91,
          has_attachments: false,
          trusted_sender: false,
        },
      ],
    },
  ]
}

describe('BulkCleanupTab (R3-14)', () => {
  it('groups candidates by sender, starts ALL rows and groups UNCHECKED, shows amber warning badges, and never offers Delete Forever', async () => {
    const groups = makeSampleGroups()
    render(
      <BulkCleanupTab
        loadGroups={async () => ({ groups, total_count: 3 })}
      />,
    )

    expect(await screen.findByTestId('bulk-group-promo.example')).toBeTruthy()
    expect(screen.getByTestId('bulk-group-news.example')).toBeTruthy()

    // All checkboxes strictly start unchecked
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes.length).toBeGreaterThanOrEqual(5)
    for (const cb of checkboxes) {
      expect(cb.checked).toBe(false)
    }

    // Move to Bin button starts disabled with count 0 and max 50 label
    const moveBtn = screen.getByTestId('bulk-cleanup-move-bin-btn') as HTMLButtonElement
    expect(moveBtn.disabled).toBe(true)
    expect(moveBtn.textContent).toContain('Move 0 to Bin (max 50)')

    // Amber warning badges appear for attachments, confidence < 0.80, and trusted sender
    expect(screen.getByTestId('bulk-warn-attach-mail-2')).toBeTruthy()
    expect(screen.getByTestId('bulk-warn-conf-mail-2').textContent).toContain('65%')
    expect(screen.getByTestId('bulk-warn-trusted-mail-2')).toBeTruthy()
    expect(screen.queryByTestId('bulk-warn-attach-mail-1')).toBeNull()
    expect(screen.queryByTestId('bulk-warn-conf-mail-1')).toBeNull()

    // Never offers bulk Delete Forever
    expect(screen.queryByText(/delete forever/i)).toBeNull()
  })

  it('caps selection at 50 emails per sweep even when a sender group has 55 items', async () => {
    const bigItems = Array.from({ length: 55 }, (_, i) => ({
      id: `bulk-${i + 1}`,
      title: `Newsletter #${i + 1}`,
      sender: 'Bulk News <news@bulk.example>',
      sender_domain: 'bulk.example',
      received_at: '2026-12-28T08:00:00Z',
      proposed_disposition: 'bin',
      confidence: 0.92,
      has_attachments: false,
      trusted_sender: false,
    }))
    render(
      <BulkCleanupTab
        loadGroups={async () => ({
          groups: [{
            sender: 'Bulk News <news@bulk.example>',
            sender_domain: 'bulk.example',
            count: 55,
            items: bigItems,
          }],
          total_count: 55,
        })}
      />,
    )

    const groupCheckbox = await screen.findByLabelText('Select all from Bulk News <news@bulk.example>')
    fireEvent.click(groupCheckbox)

    const moveBtn = screen.getByTestId('bulk-cleanup-move-bin-btn')
    expect(moveBtn.textContent).toContain('Move 50 to Bin (max 50)')
    expect(screen.getByTestId('bulk-cleanup-notice').textContent).toContain('capped at 50')
  })

  it('1-click Keep in Inbox rescues the email, calls POST /api/v1/ml/train-approved with disposition keep, and persists rescue', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    const onMutated = vi.fn()
    const onRescuePersist = vi.fn()
    render(
      <BulkCleanupTab
        loadGroups={async () => ({ groups: makeSampleGroups(), total_count: 3 })}
        onRescuePersist={onRescuePersist}
        onMutated={onMutated}
      />,
    )

    const keepBtn = await screen.findByTestId('bulk-keep-mail-1')
    fireEvent.click(keepBtn)

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-row-mail-1')).toBeNull()
    })
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v1/ml/train-approved',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ record_id: 'mail-1', disposition: 'keep' }),
      }),
    )
    expect(onRescuePersist).toHaveBeenCalledWith(expect.objectContaining({ id: 'mail-1' }))
    expect(onMutated).toHaveBeenCalled()
  })

  it('executes approval-gated mail.trash_batch and supports 5s Undo via mail.untrash_batch', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ url, body })
      if (url.endsWith('/api/v1/actions')) {
        const actionType = String(body.action_type ?? '')
        const id = actionType === 'mail.trash_batch' ? 'act-trash-1' : 'act-untrash-1'
        return new Response(JSON.stringify({
          id,
          action_type: actionType,
          action_hash: `hash-${id}`,
          state: 'pending',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/approve')) {
        return new Response(JSON.stringify({
          id: url.includes('act-trash-1') ? 'act-trash-1' : 'act-untrash-1',
          state: 'approved',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 200 })
    })

    const loadGroups = vi.fn(async () => ({ groups: makeSampleGroups(), total_count: 3 }))
    render(<BulkCleanupTab loadGroups={loadGroups} fetchImpl={mockFetch} />)

    const cb = await screen.findByLabelText('Select 50% off weekend sale')
    fireEvent.click(cb)

    const moveBtn = screen.getByTestId('bulk-cleanup-move-bin-btn')
    expect(moveBtn.textContent).toContain('Move 1 to Bin (max 50)')
    fireEvent.click(moveBtn)

    // Shows 5s Undo toast after approval-gated mail.trash_batch
    const undoToast = await screen.findByTestId('bulk-cleanup-undo-toast')
    expect(undoToast.textContent).toContain('Moved 1 email to Bin')
    expect(calls[0]?.url).toBe('/api/v1/actions')
    expect(calls[0]?.body.action_type).toBe('mail.trash_batch')
    expect(calls[1]?.url).toBe('/api/v1/actions/act-trash-1/approve')

    // Clicking Undo executes approval-gated mail.untrash_batch referencing act-trash-1
    fireEvent.click(screen.getByTestId('bulk-cleanup-undo-btn'))
    await waitFor(() => {
      expect(calls.some((c) => c.body.action_type === 'mail.untrash_batch')).toBe(true)
    })
    const untrashCreate = calls.find((c) => c.body.action_type === 'mail.untrash_batch')
    expect(untrashCreate?.body.params).toEqual({
      mail_ids: ['mail-1'],
      undoes_action_id: 'act-trash-1',
    })
  })

  it('does NOT report success or remove row when onRescuePersist rejects', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    const onMutated = vi.fn()
    render(
      <BulkCleanupTab
        loadGroups={async () => ({ groups: makeSampleGroups(), total_count: 3 })}
        onRescuePersist={async () => { throw new Error('Persist failed') }}
        onMutated={onMutated}
      />,
    )

    fireEvent.click(await screen.findByTestId('bulk-keep-mail-1'))
    expect(await screen.findByTestId('bulk-cleanup-error')).toBeTruthy()
    expect(screen.getByTestId('bulk-cleanup-error').textContent).toContain('Persist failed')
    expect(screen.getByTestId('bulk-row-mail-1')).toBeTruthy()
    expect(screen.queryByTestId('bulk-cleanup-notice')).toBeNull()
    expect(onMutated).not.toHaveBeenCalled()
  })

  it('retains the Undo button when mail.untrash_batch fails so the user can retry', async () => {
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.endsWith('/api/v1/actions') && body.action_type === 'mail.trash_batch') {
        return new Response(JSON.stringify({ id: 'act-trash-2', action_hash: 'h-2', state: 'pending' }), { status: 200 })
      }
      if (url.includes('/act-trash-2/approve')) {
        return new Response(JSON.stringify({
          id: 'act-trash-2',
          state: 'approved',
          receipt: { trashed_ids: ['mail-1'] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ message: 'Transient untrash failure' }), { status: 500 })
    })

    render(
      <BulkCleanupTab
        loadGroups={async () => ({ groups: makeSampleGroups(), total_count: 3 })}
        fetchImpl={mockFetch}
      />,
    )

    fireEvent.click(await screen.findByLabelText('Select 50% off weekend sale'))
    fireEvent.click(screen.getByTestId('bulk-cleanup-move-bin-btn'))
    expect(await screen.findByTestId('bulk-cleanup-undo-toast')).toBeTruthy()

    fireEvent.click(screen.getByTestId('bulk-cleanup-undo-btn'))
    expect(await screen.findByTestId('bulk-cleanup-error')).toBeTruthy()
    expect(screen.getByTestId('bulk-cleanup-undo-btn')).toBeTruthy()
  })
})
