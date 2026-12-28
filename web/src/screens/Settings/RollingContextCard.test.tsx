// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RollingContextCard } from './RollingContextCard'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RollingContextCard (R3-16)', () => {
  it('renders Person & Topic Context Cards, supports create/edit/delete, and shows non-PHI and 90-day notes', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/v1/context-cards/people') && method === 'GET') {
        return new Response(JSON.stringify({
          people: [
            {
              id: 'p-1',
              display_label: 'Ritu Verma',
              email_addresses: ['ritu@firm.example', 'ritu.ca@alt.example'],
              role: 'Chartered Accountant',
              projects: ['FY2026-27 Tax'],
              reply_tone: 'concise',
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/api/v1/context-cards/topics') && method === 'GET') {
        return new Response(JSON.stringify({
          topics: [
            {
              id: 't-1',
              title: 'Clinic Renovation',
              summary: 'Synthetic contractor quotes and lighting schedule.',
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/api/v1/context-cards/people') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({
          id: body.id ?? 'p-2',
          ...body,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/context-cards/people/p-1') && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/v1/context-cards/topics') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({
          id: body.id ?? 't-2',
          ...body,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/context-cards/topics/t-1') && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    render(<RollingContextCard fetchImpl={fetchMock as unknown as typeof fetch} />)

    expect(screen.getByTestId('rolling-context-card')).toBeTruthy()
    expect(await screen.findByTestId('person-card-p-1')).toBeTruthy()
    expect(screen.getByText(/Never add patient records/i)).toBeTruthy()
    expect(screen.getByText(/90 days/i)).toBeTruthy()
    expect(screen.getByTestId('topic-card-t-1')).toBeTruthy()

    // Create a new Person Context Card
    fireEvent.change(screen.getByLabelText('Person name'), { target: { value: 'Karan Mehta' } })
    fireEvent.change(screen.getByLabelText('Person email IDs'), { target: { value: 'karan@vendor.example, ops@vendor.example' } })
    fireEvent.change(screen.getByLabelText('Person role'), { target: { value: 'Vendor Lead' } })
    fireEvent.change(screen.getByLabelText('Person projects'), { target: { value: 'Equipment Supply' } })
    fireEvent.change(screen.getByLabelText('Preferred tone'), { target: { value: 'direct' } })
    fireEvent.click(screen.getByTestId('save-person-card-btn'))

    expect(await screen.findByTestId('person-card-p-2')).toBeTruthy()
    expect(screen.getByTestId('person-card-p-2').textContent).toContain('karan@vendor.example, ops@vendor.example')

    // Delete original Person Context Card
    fireEvent.click(screen.getByTestId('delete-person-p-1'))
    await waitFor(() => {
      expect(screen.queryByTestId('person-card-p-1')).toBeNull()
    })

    // Create and delete Topic Context Card
    fireEvent.change(screen.getByLabelText('Topic title'), { target: { value: 'Annual Audit' } })
    fireEvent.change(screen.getByLabelText('Topic summary'), { target: { value: 'Collect GST invoices by March.' } })
    fireEvent.click(screen.getByTestId('save-topic-card-btn'))

    expect(await screen.findByTestId('topic-card-t-2')).toBeTruthy()

    fireEvent.click(screen.getByTestId('delete-topic-t-1'))
    await waitFor(() => {
      expect(screen.queryByTestId('topic-card-t-1')).toBeNull()
    })
  })

  it('surfaces 422 C3 leak-check errors cleanly when saving sensitive/patient content', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return new Response(JSON.stringify({ people: [], topics: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/v1/context-cards/people') && method === 'POST') {
        return new Response(JSON.stringify({
          code: 'leak_blocked',
          message: 'Detected possible patient identifier — rolling context must be strictly non-PHI.',
        }), { status: 422, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    render(<RollingContextCard fetchImpl={fetchMock as unknown as typeof fetch} />)
    await waitFor(() => {
      expect(screen.getByTestId('person-context-form')).toBeTruthy()
    })

    fireEvent.change(screen.getByLabelText('Person name'), { target: { value: 'Synthetic Blocked Entry' } })
    fireEvent.change(screen.getByLabelText('Person email IDs'), { target: { value: 'blocked@example.test' } })
    fireEvent.click(screen.getByTestId('save-person-card-btn'))

    const alert = await screen.findByTestId('rolling-context-leak-error')
    expect(alert.textContent).toContain('Leak check blocked (422)')
    expect(alert.textContent).toContain('strictly non-PHI')
  })

  it('preserves Topic keywords when editing and saving a Topic Context Card', async () => {
    let lastPostedTopic: Record<string, unknown> | null = null
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/v1/context-cards/people') && method === 'GET') {
        return new Response(JSON.stringify({ people: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/api/v1/context-cards/topics') && method === 'GET') {
        return new Response(JSON.stringify({
          topics: [
            {
              id: 't-kw-1',
              title: 'FY2026-27 Tax',
              summary: 'Advance tax prep',
              keywords: ['gst', 'advance-tax'],
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/api/v1/context-cards/topics') && method === 'POST') {
        lastPostedTopic = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ id: 't-kw-1', ...lastPostedTopic }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    render(<RollingContextCard fetchImpl={fetchMock as unknown as typeof fetch} />)
    expect(await screen.findByTestId('topic-card-t-kw-1')).toBeTruthy()
    fireEvent.click(screen.getByTestId('edit-topic-t-kw-1'))
    fireEvent.change(screen.getByLabelText('Topic summary'), { target: { value: 'Updated advance tax prep' } })
    fireEvent.click(screen.getByTestId('save-topic-card-btn'))

    await waitFor(() => {
      expect(lastPostedTopic).not.toBeNull()
    })
    expect(lastPostedTopic!.keywords).toEqual(['gst', 'advance-tax'])
  })
})
