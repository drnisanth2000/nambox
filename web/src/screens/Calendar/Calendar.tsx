// R3-17 (#14, D7, D15): Dedicated /calendar screen listing upcoming canonical calendar_event
// records with local 12h AM/PM date/time, location, notes, Download .ics, Add to Google Calendar
// (STRICTLY hidden when event.is_phi === true), Delete, and + New Event inline form.
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  buildNonPhiGCalDeepLink,
  calendarEventIcsUrl,
  createCalendarEvent,
  deleteCalendarEvent,
  listCalendarEvents,
  Wave4ApiError,
  type CalendarEventItem,
  type CalendarEventsResponse,
} from '../../api/wave4'
import { Icon } from '../../app/icons'
import {
  addHoursSameDayLocalTimeInput,
  formatLocalDateInput,
  formatLocalTime,
  formatLocalTimeInput,
} from '../../ui/formatTime'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Calendar.module.css'

export interface CalendarProps {
  refreshTick?: number
  onMutated?: () => void
  /** Optional custom loader for deterministic tests. */
  loadEvents?: () => Promise<CalendarEventsResponse>
  /** Optional custom fetch implementation for tests. */
  fetchImpl?: typeof globalThis.fetch
}

function combineLocalDateTimeToIso(dateStr: string, timeStr: string): string | null {
  if (!dateStr) return null
  const safeTime = timeStr || formatLocalTimeInput()
  const local = new Date(`${dateStr}T${safeTime}:00`)
  if (!Number.isFinite(local.getTime())) return null
  return local.toISOString()
}

export function Calendar({ refreshTick = 0, onMutated, loadEvents, fetchImpl }: CalendarProps = {}) {
  const [items, setItems] = useState<CalendarEventItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  // + New Event inline form state (defaults to current local date & time)
  const [formOpen, setFormOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [dateStr, setDateStr] = useState(() => formatLocalDateInput())
  const [startTime, setStartTime] = useState(() => formatLocalTimeInput())
  const [endTime, setEndTime] = useState(() => addHoursSameDayLocalTimeInput(new Date(), 1))
  const [location, setLocation] = useState('')
  const [notes, setNotes] = useState('')

  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchItems = useCallback(async () => {
    const gen = ++requestGenRef.current
    setLoading(true)
    setError(null)
    try {
      const res = loadEvents
        ? await loadEvents()
        : await listCalendarEvents({ ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current || requestGenRef.current !== gen) return
      setItems(res.items)
    } catch (err) {
      if (!mountedRef.current || requestGenRef.current !== gen) return
      if (err instanceof Wave4ApiError && err.status === 404) {
        setItems([])
      } else {
        setError(err instanceof Error ? err.message : 'Could not load calendar events.')
      }
    } finally {
      if (mountedRef.current && requestGenRef.current === gen) setLoading(false)
    }
  }, [fetchImpl, loadEvents])

  useEffect(() => {
    void fetchItems()
  }, [fetchItems, refreshTick])

  const handleCreate = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    if (creating) return
    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      setError('Enter a title for the calendar event.')
      return
    }
    const startIso = combineLocalDateTimeToIso(dateStr, startTime)
    if (!startIso) {
      setError('Choose a valid date and start time.')
      return
    }
    const endIso = endTime ? combineLocalDateTimeToIso(dateStr, endTime) : null
    if (endIso && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      setError('End time must be after start time.')
      return
    }

    requestGenRef.current += 1
    setCreating(true)
    setError(null)
    setNotice(null)
    try {
      const created = await createCalendarEvent(
        {
          title: trimmedTitle,
          start_at: startIso,
          ...(endIso ? { end_at: endIso } : {}),
          ...(location.trim() ? { location: location.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return
      requestGenRef.current += 1
      setItems((prev) => [created, ...prev])
      const now = new Date()
      setTitle('')
      setDateStr(formatLocalDateInput(now))
      setStartTime(formatLocalTimeInput(now))
      setEndTime(addHoursSameDayLocalTimeInput(now, 1))
      setLocation('')
      setNotes('')
      setFormOpen(false)
      setNotice(`Saved event "${created.title}" for ${formatLocalTime(created.start_at)}.`)
      window.dispatchEvent(new CustomEvent('nambox:calendar-updated'))
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not create calendar event.')
    } finally {
      if (mountedRef.current) setCreating(false)
    }
  }, [creating, dateStr, endTime, fetchImpl, location, notes, onMutated, startTime, title])

  const handleDelete = useCallback(async (ev: CalendarEventItem) => {
    if (busyId) return
    requestGenRef.current += 1
    setBusyId(ev.id)
    setError(null)
    setNotice(null)
    try {
      await deleteCalendarEvent(ev.id, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current) return
      requestGenRef.current += 1
      setItems((prev) => prev.filter((item) => item.id !== ev.id))
      setNotice(`Deleted event "${ev.title}".`)
      window.dispatchEvent(new CustomEvent('nambox:calendar-updated'))
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not delete calendar event.')
    } finally {
      if (mountedRef.current) setBusyId(null)
    }
  }, [busyId, fetchImpl, onMutated])

  return (
    <div className={css.root} data-testid="calendar-screen">
      <div className={css.headerRow}>
        <div>
          <ScreenHeader eyebrow="CALENDAR" title="Calendar" />
          <p className={css.subtitle}>
            Upcoming events saved from Inbox or created here. Export any event as .ics or open non-PHI events in Google Calendar.
          </p>
        </div>
        <button
          type="button"
          className={css.primaryBtn}
          data-testid="calendar-new-event-toggle"
          onClick={() => {
            const nextOpen = !formOpen
            if (nextOpen) {
              const now = new Date()
              setDateStr(formatLocalDateInput(now))
              setStartTime(formatLocalTimeInput(now))
              setEndTime(addHoursSameDayLocalTimeInput(now, 1))
            }
            setFormOpen(nextOpen)
            setError(null)
          }}
        >
          <Icon name={formOpen ? 'close' : 'plus'} size={14} />
          <span>{formOpen ? 'Cancel' : '+ New Event'}</span>
        </button>
      </div>

      {notice ? (
        <div className={css.notice} role="status" data-testid="calendar-notice">
          <span>{notice}</span>
        </div>
      ) : null}

      {error ? (
        <div className={css.error} role="alert" data-testid="calendar-error">
          <span>{error}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => void fetchItems()}>
            Retry
          </button>
        </div>
      ) : null}

      {formOpen ? (
        <form
          className={css.formCard}
          data-testid="calendar-new-event-form"
          onSubmit={(e) => void handleCreate(e)}
        >
          <div className={css.field}>
            <label htmlFor="cal-new-title" className={css.fieldLabel}>Event title</label>
            <input
              id="cal-new-title"
              type="text"
              className={css.input}
              aria-label="Event title"
              placeholder="e.g. Quarterly CA Review Call"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className={css.formGrid}>
            <div className={css.field}>
              <label htmlFor="cal-new-date" className={css.fieldLabel}>Date</label>
              <input
                id="cal-new-date"
                type="date"
                className={css.input}
                aria-label="Event date"
                value={dateStr}
                onChange={(e) => setDateStr(e.target.value)}
              />
            </div>
            <div className={css.field}>
              <label htmlFor="cal-new-start" className={css.fieldLabel}>Start time</label>
              <input
                id="cal-new-start"
                type="time"
                className={css.input}
                aria-label="Start time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
              />
            </div>
            <div className={css.field}>
              <label htmlFor="cal-new-end" className={css.fieldLabel}>End time</label>
              <input
                id="cal-new-end"
                type="time"
                className={css.input}
                aria-label="End time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
              />
            </div>
          </div>
          <div className={css.field}>
            <label htmlFor="cal-new-location" className={css.fieldLabel}>Location (optional)</label>
            <input
              id="cal-new-location"
              type="text"
              className={css.input}
              aria-label="Location"
              placeholder="Clinic Conference Room or video link"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
          </div>
          <div className={css.field}>
            <label htmlFor="cal-new-notes" className={css.fieldLabel}>Notes (optional)</label>
            <textarea
              id="cal-new-notes"
              rows={2}
              className={css.textarea}
              aria-label="Notes"
              placeholder="Agenda or reminders…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
          <div className={css.actions}>
            <button
              type="submit"
              className={css.primaryBtn}
              disabled={creating || !title.trim() || !dateStr}
              data-testid="calendar-create-submit-btn"
            >
              <Icon name="check" size={13} />
              <span>{creating ? 'Saving…' : 'Save Event'}</span>
            </button>
            <button type="button" className={css.secondaryBtn} onClick={() => setFormOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <div className={css.emptyCard}>Loading calendar events…</div>
      ) : items.length === 0 ? (
        <div className={css.emptyCard} data-testid="calendar-empty">
          <p style={{ margin: '0 0 6px' }}>No upcoming calendar events yet.</p>
          <p style={{ margin: 0, fontSize: 12.5 }}>
            Click <strong>+ New Event</strong> above or use the Calendar button on any email in Inbox.
          </p>
        </div>
      ) : (() => {
        const nowMs = Date.now()
        const upcomingItems = items.filter((ev) => {
          const ms = Date.parse(ev.start_at)
          return !Number.isFinite(ms) || ms >= nowMs
        })
        const pastItems = items.filter((ev) => {
          const ms = Date.parse(ev.start_at)
          return Number.isFinite(ms) && ms < nowMs
        })
        const renderRow = (ev: CalendarEventItem) => {
          const isBusy = busyId === ev.id
          const gcalUrl = buildNonPhiGCalDeepLink(ev)
          const icsUrl = calendarEventIcsUrl(ev.id)
          return (
            <li key={ev.id} className={css.row} data-testid={`calendar-row-${ev.id}`}>
              <div className={css.rowTop}>
                <div className={css.rowMain}>
                  <div className={css.titleRow}>
                    <span className={css.title}>{ev.title}</span>
                    {ev.is_phi ? (
                      <span className={css.phiBadge} data-testid={`calendar-phi-badge-${ev.id}`}>
                        <Icon name="lock" size={11} />
                        <span>Patient / Classified</span>
                      </span>
                    ) : null}
                  </div>
                  <span className={css.timeBadge} data-testid={`calendar-time-${ev.id}`}>
                    <Icon name="calendar" size={12} />
                    <span>
                      {formatLocalTime(ev.start_at)}
                      {ev.end_at ? ` – ${formatLocalTime(ev.end_at)}` : ''}
                    </span>
                  </span>
                  {ev.location ? (
                    <p className={css.metaText} data-testid={`calendar-location-${ev.id}`}>
                      Location: {ev.location}
                    </p>
                  ) : null}
                  {ev.notes ? (
                    <p className={css.metaText} data-testid={`calendar-notes-${ev.id}`}>
                      {ev.notes}
                    </p>
                  ) : null}
                </div>

                <div className={css.actions}>
                  <a
                    href={icsUrl}
                    download
                    className={css.secondaryBtn}
                    data-testid={`calendar-ics-${ev.id}`}
                  >
                    <Icon name="download" size={13} />
                    <span>Download .ics</span>
                  </a>
                  {gcalUrl ? (
                    <a
                      href={gcalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={css.secondaryBtn}
                      data-testid={`calendar-gcal-${ev.id}`}
                    >
                      <Icon name="calendar" size={13} />
                      <span>Add to Google Calendar</span>
                    </a>
                  ) : null}
                  <button
                    type="button"
                    className={css.dangerBtn}
                    disabled={isBusy}
                    data-testid={`calendar-delete-${ev.id}`}
                    onClick={() => void handleDelete(ev)}
                  >
                    <Icon name="trash" size={13} />
                    <span>{isBusy ? 'Deleting…' : 'Delete'}</span>
                  </button>
                </div>
              </div>
            </li>
          )
        }
        return (
          <>
            <section aria-label="Upcoming events">
              <h2 style={{ margin: '0 0 8px', fontSize: 13.5, fontWeight: 700, color: 'var(--text-2, #486581)' }}>
                Upcoming ({upcomingItems.length})
              </h2>
              {upcomingItems.length === 0 ? (
                <div className={css.emptyCard} data-testid="calendar-upcoming-empty">
                  No upcoming events scheduled.
                </div>
              ) : (
                <div className={css.card}>
                  <ul className={css.list} data-testid="calendar-event-list">
                    {upcomingItems.map(renderRow)}
                  </ul>
                </div>
              )}
            </section>

            {pastItems.length > 0 ? (
              <section aria-label="Past events" data-testid="calendar-past-section">
                <h2 style={{ margin: '6px 0 8px', fontSize: 13.5, fontWeight: 700, color: 'var(--text-3, #7488A0)' }}>
                  Past events ({pastItems.length})
                </h2>
                <div className={css.card}>
                  <ul className={css.list} data-testid="calendar-past-list">
                    {pastItems.map(renderRow)}
                  </ul>
                </div>
              </section>
            ) : null}
          </>
        )
      })()}
    </div>
  )
}
