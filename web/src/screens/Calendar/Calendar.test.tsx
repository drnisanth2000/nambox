// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildNonPhiGCalDeepLink, calendarEventIcsUrl, type CalendarEventItem } from '../../api/wave4'
import { Calendar } from './Calendar'

const FUTURE_START_1 = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
const FUTURE_END_1 = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString()
const FUTURE_START_2 = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
const FUTURE_END_2 = new Date(Date.now() + 49 * 60 * 60 * 1000).toISOString()

const NON_PHI_EVENT: CalendarEventItem = {
  id: 'cal-101',
  title: 'Quarterly CA Tax Review',
  start_at: FUTURE_START_1,
  end_at: FUTURE_END_1,
  location: 'Conference Room B',
  notes: 'Review FY2026-27 advance tax schedule',
  is_phi: false,
}

const PHI_EVENT: CalendarEventItem = {
  id: 'cal-phi-202',
  title: 'Clinical Case Follow-Up',
  start_at: FUTURE_START_2,
  end_at: FUTURE_END_2,
  location: 'OPD Room 2',
  notes: 'Synthetic confidential clinical review',
  is_phi: true,
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Calendar screen (R3-17)', () => {
  it('buildNonPhiGCalDeepLink returns a Google Calendar URL for non-PHI events and null for PHI events', () => {
    const okLink = buildNonPhiGCalDeepLink(NON_PHI_EVENT)
    expect(okLink).not.toBeNull()
    expect(okLink).toContain('https://calendar.google.com/calendar/render?')
    expect(okLink).toContain('action=TEMPLATE')
    expect(okLink).toContain('Quarterly+CA+Tax+Review')

    expect(buildNonPhiGCalDeepLink(PHI_EVENT)).toBeNull()
  })

  it('lists upcoming events with .ics link and strictly hides Google Calendar link for PHI events', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/calendar/events')) {
        return new Response(JSON.stringify({
          total_count: 2,
          items: [NON_PHI_EVENT, PHI_EVENT],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    render(<Calendar fetchImpl={fetchMock as unknown as typeof fetch} />)

    expect(await screen.findByTestId('calendar-row-cal-101')).toBeTruthy()
    expect(screen.getByTestId('calendar-row-cal-phi-202')).toBeTruthy()
    expect(screen.getByTestId('calendar-location-cal-101').textContent).toContain('Conference Room B')
    expect(screen.getByTestId('calendar-notes-cal-101').textContent).toContain('advance tax schedule')

    // .ics links present for both events
    expect(screen.getByTestId('calendar-ics-cal-101').getAttribute('href')).toBe(calendarEventIcsUrl('cal-101'))
    expect(screen.getByTestId('calendar-ics-cal-phi-202').getAttribute('href')).toBe(calendarEventIcsUrl('cal-phi-202'))

    // Google Calendar link rendered ONLY for non-PHI event, strictly hidden for PHI
    expect(screen.getByTestId('calendar-gcal-cal-101').getAttribute('href')).toContain('calendar.google.com')
    expect(screen.queryByTestId('calendar-gcal-cal-phi-202')).toBeNull()
    expect(screen.getByTestId('calendar-phi-badge-cal-phi-202')).toBeTruthy()
  })

  it('creates a new event via + New Event inline form and deletes an event', async () => {
    const onMutated = vi.fn()
    const createdEvent: CalendarEventItem = {
      id: 'cal-new-303',
      title: 'Vendor Renewal Call',
      start_at: new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString(),
      end_at: new Date(Date.now() + 37 * 60 * 60 * 1000).toISOString(),
      location: 'Video Call',
      notes: 'Annual contract check',
      is_phi: false,
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/v1/calendar/events') && method === 'GET') {
        return new Response(JSON.stringify({ total_count: 1, items: [NON_PHI_EVENT] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/v1/calendar/events') && method === 'POST') {
        return new Response(JSON.stringify({ event: createdEvent }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/api/v1/calendar/events/cal-101') && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const updatedSpy = vi.fn()
    window.addEventListener('nambox:calendar-updated', updatedSpy)
    try {
      render(<Calendar fetchImpl={fetchMock as unknown as typeof fetch} onMutated={onMutated} />)
      expect(await screen.findByTestId('calendar-row-cal-101')).toBeTruthy()

      // Open inline + New Event form and submit
      fireEvent.click(screen.getByTestId('calendar-new-event-toggle'))
      fireEvent.change(screen.getByLabelText('Event title'), { target: { value: 'Vendor Renewal Call' } })
      fireEvent.change(screen.getByLabelText('Event date'), { target: { value: '2026-12-30' } })
      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '14:30' } })
      fireEvent.change(screen.getByLabelText('End time'), { target: { value: '15:30' } })
      fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'Video Call' } })
      fireEvent.click(screen.getByTestId('calendar-create-submit-btn'))

      expect(await screen.findByTestId('calendar-row-cal-new-303')).toBeTruthy()
      expect(onMutated).toHaveBeenCalledTimes(1)
      expect(updatedSpy).toHaveBeenCalledTimes(1)

      // Delete existing event
      fireEvent.click(screen.getByTestId('calendar-delete-cal-101'))
      await waitFor(() => {
        expect(screen.queryByTestId('calendar-row-cal-101')).toBeNull()
      })
      expect(onMutated).toHaveBeenCalledTimes(2)
      expect(updatedSpy).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('nambox:calendar-updated', updatedSpy)
    }
  })

  it('separates past events out of Upcoming into Past events section', async () => {
    const pastEvent: CalendarEventItem = {
      id: 'cal-past-1',
      title: 'Last Month Audit',
      start_at: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      is_phi: false,
    }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      total_count: 1,
      items: [NON_PHI_EVENT, pastEvent],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))

    render(<Calendar fetchImpl={fetchMock as unknown as typeof fetch} />)

    const upcomingList = await screen.findByTestId('calendar-event-list')
    expect(upcomingList.textContent).toContain('Quarterly CA Tax Review')
    expect(upcomingList.textContent).not.toContain('Last Month Audit')

    const pastList = screen.getByTestId('calendar-past-list')
    expect(pastList.textContent).toContain('Last Month Audit')
  })

  it('defaults + New Event date and start/end times to current local date and time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fixedNow = new Date(2026, 11, 30, 14, 25, 0)
      vi.setSystemTime(fixedNow)

      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        total_count: 0,
        items: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))

      render(<Calendar fetchImpl={fetchMock as unknown as typeof fetch} />)
      await screen.findByTestId('calendar-screen')

      fireEvent.click(screen.getByTestId('calendar-new-event-toggle'))
      expect((screen.getByLabelText('Event date') as HTMLInputElement).value).toBe('2026-12-30')
      expect((screen.getByLabelText('Start time') as HTMLInputElement).value).toBe('14:25')
      expect((screen.getByLabelText('End time') as HTMLInputElement).value).toBe('15:25')

      // Re-opening near midnight keeps current local date/time and omits end time rather than wrapping backward
      fireEvent.click(screen.getByTestId('calendar-new-event-toggle'))
      vi.setSystemTime(new Date(2026, 11, 30, 23, 30, 0))
      fireEvent.click(screen.getByTestId('calendar-new-event-toggle'))
      expect((screen.getByLabelText('Event date') as HTMLInputElement).value).toBe('2026-12-30')
      expect((screen.getByLabelText('Start time') as HTMLInputElement).value).toBe('23:30')
      expect((screen.getByLabelText('End time') as HTMLInputElement).value).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
})

