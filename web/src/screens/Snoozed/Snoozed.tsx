// R3-15 (#14, D7, D15): Dedicated /snoozed screen listing currently snoozed mail with
// local 12h AM/PM wake times, optional snooze_note, Unsnooze now, and inline Reschedule.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  listSnoozedMail,
  snoozeMail,
  unsnoozeMail,
  Wave3ApiError,
  type SnoozedMailItem,
  type SnoozedMailResponse,
} from '../../api/wave3'
import { useOptionalWriteCount } from '../../app/ApiContext'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import { formatLocalTime } from '../../ui/formatTime'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Snoozed.module.css'

export interface SnoozedProps {
  refreshTick?: number
  onMutated?: () => void
  /** Optional custom loader for deterministic tests. */
  loadSnoozed?: () => Promise<SnoozedMailResponse>
  /** Optional custom fetch implementation for tests. */
  fetchImpl?: typeof globalThis.fetch
}

function toDateInputValue(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
    return tomorrow.toISOString().slice(0, 10)
  }
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function toTimeInputValue(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '09:00'
  const h = String(d.getHours()).padStart(2, '0')
  const m = String(d.getMinutes()).padStart(2, '0')
  return `${h}:${m}`
}

function combineLocalDateTimeToIso(dateStr: string, timeStr: string): string | null {
  if (!dateStr) return null
  const safeTime = timeStr || '09:00'
  const local = new Date(`${dateStr}T${safeTime}:00`)
  if (!Number.isFinite(local.getTime())) return null
  return local.toISOString()
}

export function Snoozed({ refreshTick = 0, onMutated, loadSnoozed, fetchImpl }: SnoozedProps = {}) {
  const writeCount = useOptionalWriteCount()
  const [items, setItems] = useState<SnoozedMailItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set())
  const pendingIdsRef = useRef<Set<string>>(new Set())
  const [rescheduleId, setRescheduleId] = useState<string | null>(null)
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [rescheduleTime, setRescheduleTime] = useState('09:00')
  const [rescheduleNote, setRescheduleNote] = useState('')
  const initialRescheduleRef = useRef<{ id: string; date: string; time: string; iso: string } | null>(null)
  const [eventTick, setEventTick] = useState(0)
  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestGenRef.current += 1
    }
  }, [])

  const fetchItems = useCallback(async () => {
    const gen = ++requestGenRef.current
    setLoading(true)
    setError(null)
    try {
      const res = loadSnoozed
        ? await loadSnoozed()
        : await listSnoozedMail({ ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current || requestGenRef.current !== gen) return
      setItems(res.items)
    } catch (err) {
      if (!mountedRef.current || requestGenRef.current !== gen) return
      if (err instanceof Wave3ApiError && err.status === 404) {
        setItems([])
      } else {
        setError(err instanceof Error ? err.message : 'Could not load snoozed mail.')
      }
    } finally {
      if (mountedRef.current && requestGenRef.current === gen) {
        setLoading(false)
      }
    }
  }, [fetchImpl, loadSnoozed])

  useEffect(() => {
    void fetchItems()
  }, [fetchItems, refreshTick, writeCount, eventTick])

  // Subscribe to shell/cross-component snooze events so external unsnoozes update immediately.
  useEffect(() => {
    const onSnoozedUpdated = () => setEventTick((n) => n + 1)
    window.addEventListener('nambox:snoozed-updated', onSnoozedUpdated)
    return () => window.removeEventListener('nambox:snoozed-updated', onSnoozedUpdated)
  }, [])

  // Schedule a bounded wake-time refresh based on the earliest snoozed_until so expired snoozes clear automatically.
  const earliestWakeMs = useMemo(() => {
    let min: number | null = null
    for (const item of items) {
      const ms = Date.parse(item.snoozed_until)
      if (Number.isFinite(ms) && (min === null || ms < min)) {
        min = ms
      }
    }
    return min
  }, [items])

  useEffect(() => {
    if (earliestWakeMs === null) return
    const now = Date.now()
    if (earliestWakeMs <= now) return
    const delayMs = Math.max(1000, Math.min(earliestWakeMs - now + 1000, 2_147_000_000))
    const timer = window.setTimeout(() => {
      void fetchItems()
      onMutated?.()
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [earliestWakeMs, fetchItems, onMutated])

  const markRowPending = useCallback((id: string, pending: boolean) => {
    if (pending) pendingIdsRef.current.add(id)
    else pendingIdsRef.current.delete(id)
    setPendingIds(new Set(pendingIdsRef.current))
  }, [])

  const handleUnsnooze = useCallback(async (item: SnoozedMailItem) => {
    if (pendingIdsRef.current.has(item.id)) return
    markRowPending(item.id, true)
    setError(null)
    setNotice(null)
    try {
      await unsnoozeMail(item.id, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current) return
      setItems((prev) => prev.filter((x) => x.id !== item.id))
      setRescheduleId((prev) => (prev === item.id ? null : prev))
      setNotice(`Returned "${item.title}" to Inbox.`)
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not unsnooze mail.')
    } finally {
      if (mountedRef.current) markRowPending(item.id, false)
    }
  }, [fetchImpl, markRowPending, onMutated])

  const openReschedule = useCallback((item: SnoozedMailItem) => {
    if (rescheduleId === item.id) {
      setRescheduleId(null)
      initialRescheduleRef.current = null
      return
    }
    const initDate = toDateInputValue(item.snoozed_until)
    const initTime = toTimeInputValue(item.snoozed_until)
    initialRescheduleRef.current = {
      id: item.id,
      date: initDate,
      time: initTime,
      iso: item.snoozed_until,
    }
    setRescheduleId(item.id)
    setRescheduleDate(initDate)
    setRescheduleTime(initTime)
    setRescheduleNote(item.snooze_note ?? '')
  }, [rescheduleId])

  const handleSaveReschedule = useCallback(async (item: SnoozedMailItem) => {
    if (pendingIdsRef.current.has(item.id)) return
    const init = initialRescheduleRef.current
    const dateAndTimeUnchanged =
      init !== null
      && init.id === item.id
      && init.date === rescheduleDate
      && init.time === rescheduleTime
      && Number.isFinite(Date.parse(init.iso))
    const nextIso = dateAndTimeUnchanged
      ? init.iso
      : combineLocalDateTimeToIso(rescheduleDate, rescheduleTime)
    if (!nextIso) {
      setError('Choose a valid date and time to reschedule.')
      return
    }
    markRowPending(item.id, true)
    setError(null)
    setNotice(null)
    try {
      await snoozeMail(
        item.id,
        nextIso,
        rescheduleNote.trim() || undefined,
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return
      setItems((prev) =>
        prev.map((x) =>
          x.id === item.id
            ? {
                ...x,
                snoozed_until: nextIso,
                snooze_note: rescheduleNote.trim() || null,
              }
            : x,
        ),
      )
      setRescheduleId((prev) => (prev === item.id ? null : prev))
      if (initialRescheduleRef.current?.id === item.id) {
        initialRescheduleRef.current = null
      }
      setNotice(`Rescheduled "${item.title}" until ${formatLocalTime(nextIso)}.`)
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not reschedule snoozed mail.')
    } finally {
      if (mountedRef.current) markRowPending(item.id, false)
    }
  }, [fetchImpl, markRowPending, onMutated, rescheduleDate, rescheduleNote, rescheduleTime])

  return (
    <div className={css.root} data-testid="snoozed-screen">
      <ScreenHeader eyebrow="SNOOZED" title="Snoozed" />
      <p className={css.subtitle}>
        Snoozed emails stay out of Inbox until their wake time, then return automatically.
      </p>

      {notice ? (
        <div className={css.notice} role="status" data-testid="snoozed-notice">
          {notice}
        </div>
      ) : null}

      {error ? (
        <div className={css.error} role="alert" data-testid="snoozed-error">
          <span>{error}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => void fetchItems()}>
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className={css.emptyCard}>Loading snoozed mail…</div>
      ) : items.length === 0 ? (
        <div className={css.emptyCard} data-testid="snoozed-empty">
          <p style={{ margin: '0 0 8px' }}>No snoozed emails right now.</p>
          <Link to="/inbox">Back to Inbox</Link>
        </div>
      ) : (
        <div className={css.card}>
          <ul className={css.list} data-testid="snoozed-list">
            {items.map((item) => {
              const isBusy = pendingIds.has(item.id)
              const isRescheduling = rescheduleId === item.id
              return (
                <li key={item.id} className={css.row} data-testid={`snoozed-row-${item.id}`}>
                  <div className={css.rowTop}>
                    <div className={css.rowMain}>
                      <span className={css.sender}>{item.sender}</span>
                      <span className={css.title}>{item.title}</span>
                      <span className={css.untilBadge} data-testid={`snoozed-until-${item.id}`}>
                        <Icon name="clock" size={12} />
                        <span>Snoozed until {formatLocalTime(item.snoozed_until)}</span>
                      </span>
                      {item.snooze_note ? (
                        <p className={css.noteText} data-testid={`snoozed-note-${item.id}`}>
                          Note: {item.snooze_note}
                        </p>
                      ) : null}
                    </div>

                    <div className={css.actions}>
                      <button
                        type="button"
                        className={css.secondaryBtn}
                        disabled={isBusy}
                        data-testid={`snoozed-reschedule-btn-${item.id}`}
                        onClick={() => openReschedule(item)}
                      >
                        <Icon name="calendar" size={13} />
                        <span>{isRescheduling ? 'Cancel' : 'Reschedule'}</span>
                      </button>
                      <button
                        type="button"
                        className={css.primaryBtn}
                        disabled={isBusy}
                        data-testid={`snoozed-unsnooze-btn-${item.id}`}
                        onClick={() => void handleUnsnooze(item)}
                      >
                        <Icon name="inbox" size={13} />
                        <span>{isBusy ? 'Working…' : 'Unsnooze now'}</span>
                      </button>
                    </div>
                  </div>

                  {isRescheduling ? (
                    <div className={css.rescheduleBar} data-testid={`snoozed-reschedule-form-${item.id}`}>
                      <input
                        type="date"
                        className={css.input}
                        aria-label="Reschedule date"
                        value={rescheduleDate}
                        onChange={(e) => setRescheduleDate(e.target.value)}
                      />
                      <input
                        type="time"
                        className={css.input}
                        aria-label="Reschedule time"
                        value={rescheduleTime}
                        onChange={(e) => setRescheduleTime(e.target.value)}
                      />
                      <input
                        type="text"
                        className={css.input}
                        aria-label="Reschedule note"
                        placeholder="Optional note…"
                        value={rescheduleNote}
                        onChange={(e) => setRescheduleNote(e.target.value)}
                      />
                      <button
                        type="button"
                        className={css.primaryBtn}
                        disabled={isBusy || !rescheduleDate}
                        data-testid={`snoozed-reschedule-save-${item.id}`}
                        onClick={() => void handleSaveReschedule(item)}
                      >
                        Save
                      </button>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
