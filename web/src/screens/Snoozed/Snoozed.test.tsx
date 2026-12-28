// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SnoozedMailResponse } from '../../api/wave3'
import { Snoozed } from './Snoozed'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function sampleSnoozed(): SnoozedMailResponse {
  return {
    total_count: 2,
    items: [
      {
        id: 'mail-snz-1',
        title: 'Lab equipment quote follow-up',
        sender: 'Vendor Desk <quotes@vendor.example>',
        snoozed_until: '2026-12-29T09:30:00Z',
        snooze_note: 'Check after morning rounds',
      },
      {
        id: 'mail-snz-2',
        title: 'Quarterly tax reminder',
        sender: 'CA Office <ca@advisory.example>',
        snoozed_until: '2026-12-30T14:00:00Z',
        snooze_note: null,
      },
    ],
  }
}

describe('Snoozed screen (R3-15)', () => {
  it('lists snoozed mail with local 12h AM/PM wake time and optional snooze note', async () => {
    render(<Snoozed loadSnoozed={async () => sampleSnoozed()} />)

    expect(await screen.findByTestId('snoozed-row-mail-snz-1')).toBeTruthy()
    expect(screen.getByTestId('snoozed-row-mail-snz-2')).toBeTruthy()
    expect(screen.getByTestId('snoozed-until-mail-snz-1').textContent).toMatch(/Snoozed until .*(AM|PM)/i)
    expect(screen.getByTestId('snoozed-note-mail-snz-1').textContent).toContain('Check after morning rounds')
    expect(screen.queryByTestId('snoozed-note-mail-snz-2')).toBeNull()
  })

  it('Unsnooze now calls POST /api/v1/mail/:id/unsnooze and removes the row', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const onMutated = vi.fn()

    render(
      <Snoozed
        loadSnoozed={async () => sampleSnoozed()}
        fetchImpl={mockFetch}
        onMutated={onMutated}
      />,
    )

    const unsnoozeBtn = await screen.findByTestId('snoozed-unsnooze-btn-mail-snz-1')
    fireEvent.click(unsnoozeBtn)

    await waitFor(() => {
      expect(screen.queryByTestId('snoozed-row-mail-snz-1')).toBeNull()
    })
    expect(calls).toEqual([
      { url: '/api/v1/mail/mail-snz-1/unsnooze', method: 'POST' },
    ])
    expect(onMutated).toHaveBeenCalled()
  })

  it('Reschedule opens inline date/time picker, calls POST /api/v1/mail/:id/snooze, and updates the row', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ url: String(input), body })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const onMutated = vi.fn()

    render(
      <Snoozed
        loadSnoozed={async () => sampleSnoozed()}
        fetchImpl={mockFetch}
        onMutated={onMutated}
      />,
    )

    fireEvent.click(await screen.findByTestId('snoozed-reschedule-btn-mail-snz-2'))
    expect(screen.getByTestId('snoozed-reschedule-form-mail-snz-2')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Reschedule date'), { target: { value: '2027-01-05' } })
    fireEvent.change(screen.getByLabelText('Reschedule time'), { target: { value: '11:15' } })
    fireEvent.change(screen.getByLabelText('Reschedule note'), { target: { value: 'Review after GST filing' } })
    fireEvent.click(screen.getByTestId('snoozed-reschedule-save-mail-snz-2'))

    await waitFor(() => {
      expect(calls.length).toBe(1)
    })
    expect(calls[0]?.url).toBe('/api/v1/mail/mail-snz-2/snooze')
    expect(typeof calls[0]?.body.snoozed_until).toBe('string')
    expect(calls[0]?.body.snooze_note).toBe('Review after GST filing')
    expect(await screen.findByTestId('snoozed-note-mail-snz-2')).toBeTruthy()
    expect(screen.getByTestId('snoozed-note-mail-snz-2').textContent).toContain('Review after GST filing')
    expect(onMutated).toHaveBeenCalled()
  })

  it('tracks pending mutations per-row so clicking row B while row A is in flight does not drop row B', async () => {
    let resolveA!: () => void
    const calls: string[] = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('mail-snz-1')) {
        await new Promise<void>((r) => { resolveA = r })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    render(<Snoozed loadSnoozed={async () => sampleSnoozed()} fetchImpl={mockFetch} />)

    fireEvent.click(await screen.findByTestId('snoozed-unsnooze-btn-mail-snz-1'))
    fireEvent.click(screen.getByTestId('snoozed-unsnooze-btn-mail-snz-2'))

    await waitFor(() => {
      expect(calls).toContain('/api/v1/mail/mail-snz-1/unsnooze')
      expect(calls).toContain('/api/v1/mail/mail-snz-2/unsnooze')
    })

    resolveA()
    await waitFor(() => {
      expect(screen.queryByTestId('snoozed-row-mail-snz-1')).toBeNull()
      expect(screen.queryByTestId('snoozed-row-mail-snz-2')).toBeNull()
    })
  })

  it('reloads automatically when nambox:snoozed-updated is dispatched', async () => {
    let callCount = 0
    const loadSnoozed = vi.fn(async (): Promise<SnoozedMailResponse> => {
      callCount += 1
      if (callCount === 1) return sampleSnoozed()
      return { total_count: 0, items: [] }
    })

    render(<Snoozed loadSnoozed={loadSnoozed} />)
    expect(await screen.findByTestId('snoozed-row-mail-snz-1')).toBeTruthy()

    window.dispatchEvent(new CustomEvent('nambox:snoozed-updated'))
    expect(await screen.findByTestId('snoozed-empty')).toBeTruthy()
    expect(loadSnoozed).toHaveBeenCalledTimes(2)
  })

  it('preserves the original snoozed_until instant when only the note changes during Reschedule', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ url: String(input), body })
      return new Response(JSON.stringify({ id: 'mail-snz-1' }), { status: 200 })
    })

    render(<Snoozed loadSnoozed={async () => sampleSnoozed()} fetchImpl={mockFetch} />)

    fireEvent.click(await screen.findByTestId('snoozed-reschedule-btn-mail-snz-1'))
    fireEvent.change(screen.getByLabelText('Reschedule note'), { target: { value: 'Updated note only' } })
    fireEvent.click(screen.getByTestId('snoozed-reschedule-save-mail-snz-1'))

    await waitFor(() => {
      expect(calls.length).toBe(1)
    })
    expect(calls[0]?.body.snoozed_until).toBe('2026-12-29T09:30:00Z')
    expect(calls[0]?.body.snooze_note).toBe('Updated note only')
  })
})
