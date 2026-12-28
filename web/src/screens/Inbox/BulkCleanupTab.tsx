// R3-14 (#16, D5, M2): Sender-grouped Bulk Clean-up tab.
// - Groups bin/spam/unsubscribe-proposed non-PHI emails by sender.
// - ALL groups and rows start UNCHECKED by default.
// - Shows amber warning badges for attachments, confidence < 0.80, or trusted senders.
// - 1-click "Keep in Inbox" rescue pill trains Local ML negatively via /api/v1/ml/train-approved.
// - Caps each sweep at 50 emails max, executes approval-gated mail.trash_batch with 5s Undo
//   (mail.untrash_batch), and NEVER offers bulk Delete Forever.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { trainMlApproved } from '../../api/ai'
import {
  listBulkCleanupGroups,
  proposeAndApproveAction,
  Wave3ApiError,
  type BulkCleanupGroup,
  type BulkCleanupItem,
} from '../../api/wave3'
import { Icon } from '../../app/icons'
import { formatLocalTime } from '../../ui/formatTime'
import css from './BulkCleanupTab.module.css'

export const MAX_BULK_CLEANUP_SWEEP = 50
const LOW_CONFIDENCE_THRESHOLD = 0.80

export interface BulkCleanupTabProps {
  /** Optional custom loader (primarily for tests). */
  loadGroups?: () => Promise<{ groups: BulkCleanupGroup[]; total_count: number }>
  /** Optional persistence callback to clear cleanup disposition via editRecord so rescued mail stays out across reloads. */
  onRescuePersist?: (item: BulkCleanupItem) => void | Promise<void>
  /** Optional callback after a sweep or rescue mutates Inbox state. */
  onMutated?: () => void
  /** Optional custom fetch implementation for wave3 calls in tests. */
  fetchImpl?: typeof globalThis.fetch
}

interface ActiveUndoBanner {
  actionId: string
  mailIds: string[]
  restoredItems: BulkCleanupItem[]
  secondsLeft: number
  timerId: number
  tickId: number
}

function dispositionLabel(disp: string): string {
  switch (disp.toLowerCase()) {
    case 'spam':
      return 'Proposed: Spam'
    case 'unsubscribe':
      return 'Proposed: Unsubscribe'
    default:
      return 'Proposed: Bin (30d)'
  }
}

export function BulkCleanupTab({ loadGroups, onRescuePersist, onMutated, fetchImpl }: BulkCleanupTabProps) {
  const [groups, setGroups] = useState<BulkCleanupGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // ALL groups and rows strictly start UNCHECKED by default.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [rescuingId, setRescuingId] = useState<string | null>(null)
  const [undoBanner, setUndoBanner] = useState<ActiveUndoBanner | null>(null)
  const undoBannerRef = useRef<ActiveUndoBanner | null>(null)
  const mountedRef = useRef(true)
  const nonceRef = useRef(0)

  const clearUndoTimers = useCallback((banner: ActiveUndoBanner | null) => {
    if (!banner) return
    window.clearTimeout(banner.timerId)
    window.clearInterval(banner.tickId)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearUndoTimers(undoBannerRef.current)
      undoBannerRef.current = null
    }
  }, [clearUndoTimers])

  const fetchCleanup = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = loadGroups
        ? await loadGroups()
        : await listBulkCleanupGroups({ ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current) return
      // Extra client-side safety guard: never display PHI items in Bulk Clean-up.
      const safeGroups = res.groups
        .map((g) => {
          const items = g.items.filter((item) => item.is_phi !== true)
          return { ...g, count: items.length, items }
        })
        .filter((g) => g.items.length > 0)
      setGroups(safeGroups)
      setSelectedIds(new Set())
    } catch (err) {
      if (!mountedRef.current) return
      if (err instanceof Wave3ApiError && err.status === 404) {
        setGroups([])
      } else {
        setError(err instanceof Error ? err.message : 'Could not load Bulk Clean-up candidates.')
      }
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [fetchImpl, loadGroups])

  useEffect(() => {
    void fetchCleanup()
  }, [fetchCleanup])

  const totalCandidates = useMemo(
    () => groups.reduce((acc, g) => acc + g.items.length, 0),
    [groups],
  )

  const toggleItem = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
        return next
      }
      if (next.size >= MAX_BULK_CLEANUP_SWEEP) {
        setNotice(`Selection capped at ${MAX_BULK_CLEANUP_SWEEP} emails per sweep.`)
        return prev
      }
      next.add(id)
      return next
    })
  }, [])

  const toggleGroup = useCallback((group: BulkCleanupGroup) => {
    const itemIds = group.items.map((i) => i.id)
    setSelectedIds((prev) => {
      const allSelected = itemIds.length > 0 && itemIds.every((id) => prev.has(id))
      const next = new Set(prev)
      if (allSelected) {
        for (const id of itemIds) next.delete(id)
        return next
      }
      let hitCap = false
      for (const id of itemIds) {
        if (next.has(id)) continue
        if (next.size >= MAX_BULK_CLEANUP_SWEEP) {
          hitCap = true
          break
        }
        next.add(id)
      }
      if (hitCap) {
        setNotice(`Selection capped at ${MAX_BULK_CLEANUP_SWEEP} emails per sweep.`)
      }
      return next
    })
  }, [])

  const handleKeepInInbox = useCallback(async (item: BulkCleanupItem) => {
    if (rescuingId) return
    setRescuingId(item.id)
    setError(null)
    try {
      await trainMlApproved({
        record_id: item.id,
        disposition: 'keep',
      })
      if (onRescuePersist) {
        try {
          await onRescuePersist(item)
        } catch {
          // Gracefully ignore persistence errors in standalone harnesses
        }
      }
      if (!mountedRef.current) return
      setGroups((prev) =>
        prev
          .map((g) => {
            const remaining = g.items.filter((i) => i.id !== item.id)
            return { ...g, count: remaining.length, items: remaining }
          })
          .filter((g) => g.items.length > 0),
      )
      setSelectedIds((prev) => {
        if (!prev.has(item.id)) return prev
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
      setNotice(`Kept "${item.title}" in Inbox — Local ML learned to keep similar mail.`)
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not rescue mail to Inbox.')
    } finally {
      if (mountedRef.current) setRescuingId(null)
    }
  }, [onMutated, rescuingId])

  const handleMoveSelectedToBin = useCallback(async () => {
    const ids = Array.from(selectedIds).slice(0, MAX_BULK_CLEANUP_SWEEP).sort()
    if (ids.length === 0 || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    nonceRef.current += 1
    const key = `r3-bulk-bin-${ids.length}-${Date.now()}-${nonceRef.current}`.slice(0, 180)
    const idSet = new Set(ids)
    const snapshotItems: BulkCleanupItem[] = []
    for (const g of groups) {
      for (const item of g.items) {
        if (idSet.has(item.id)) snapshotItems.push(item)
      }
    }

    try {
      const approved = await proposeAndApproveAction(
        {
          actionType: 'mail.trash_batch',
          params: { mail_ids: ids },
          rationale: `Bulk Clean-up sweep: move ${ids.length} selected email(s) to Bin (30d safety net).`,
          aboutRecordId: null,
          idempotencyKey: key,
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return

      setGroups((prev) =>
        prev
          .map((g) => {
            const remaining = g.items.filter((i) => !idSet.has(i.id))
            return { ...g, count: remaining.length, items: remaining }
          })
          .filter((g) => g.items.length > 0),
      )
      setSelectedIds(new Set())

      clearUndoTimers(undoBannerRef.current)
      const banner: ActiveUndoBanner = {
        actionId: approved.id,
        mailIds: ids,
        restoredItems: snapshotItems,
        secondsLeft: 5,
        timerId: 0,
        tickId: 0,
      }
      banner.tickId = window.setInterval(() => {
        if (!mountedRef.current) return
        setUndoBanner((prev) =>
          prev && prev.actionId === banner.actionId
            ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) }
            : prev,
        )
      }, 1000)
      banner.timerId = window.setTimeout(() => {
        clearUndoTimers(banner)
        if (undoBannerRef.current?.actionId === banner.actionId) {
          undoBannerRef.current = null
        }
        if (mountedRef.current) {
          setUndoBanner((prev) => (prev?.actionId === banner.actionId ? null : prev))
        }
      }, 5000)
      undoBannerRef.current = banner
      setUndoBanner(banner)
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not move selected emails to Bin.')
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, clearUndoTimers, fetchImpl, groups, onMutated, selectedIds])

  const handleUndoSweep = useCallback(async () => {
    if (busy) {
      setNotice('Please wait for the current sweep to finish before undoing.')
      return
    }
    const active = undoBannerRef.current
    if (!active) return
    if (!active.actionId) {
      setError('Cannot undo yet — the batch action ID is not settled.')
      return
    }
    clearUndoTimers(active)
    undoBannerRef.current = null
    setUndoBanner(null)
    setBusy(true)
    setError(null)
    nonceRef.current += 1
    const key = `r3-bulk-untrash-${active.actionId.slice(0, 24)}-${Date.now()}-${nonceRef.current}`.slice(0, 180)
    try {
      await proposeAndApproveAction(
        {
          actionType: 'mail.untrash_batch',
          params: {
            mail_ids: active.mailIds,
            undoes_action_id: active.actionId,
          },
          rationale: `Undo Bulk Clean-up sweep for ${active.mailIds.length} email(s).`,
          aboutRecordId: null,
          idempotencyKey: key,
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return
      setNotice(`Restored ${active.mailIds.length} email(s) from Bin.`)
      await fetchCleanup()
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not undo Bin sweep.')
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, clearUndoTimers, fetchCleanup, fetchImpl, onMutated])

  const selectedCount = selectedIds.size

  return (
    <section
      className={css.root}
      aria-label="Bulk Clean-up"
      data-testid="bulk-cleanup-tab-panel"
    >
      <div className={css.toolbar}>
        <div className={css.toolbarInfo}>
          <span className={css.toolbarTitle}>
            Bulk Clean-up ({totalCandidates} {totalCandidates === 1 ? 'email' : 'emails'} across {groups.length} {groups.length === 1 ? 'sender' : 'senders'})
          </span>
          <span className={css.toolbarSub}>
            Grouped by sender · Everything starts unchecked · Moves to Bin (30-day safety net), never permanent delete.
          </span>
        </div>
        <div className={css.toolbarActions}>
          {selectedCount > 0 ? (
            <button
              type="button"
              className={css.secondaryBtn}
              disabled={busy}
              onClick={() => setSelectedIds(new Set())}
            >
              Clear selection
            </button>
          ) : null}
          <button
            type="button"
            className={css.primaryBtn}
            disabled={selectedCount === 0 || busy}
            data-testid="bulk-cleanup-move-bin-btn"
            onClick={() => void handleMoveSelectedToBin()}
          >
            <Icon name="trash" size={14} />
            <span>
              {busy
                ? 'Moving to Bin…'
                : `Move ${selectedCount} to Bin (max ${MAX_BULK_CLEANUP_SWEEP})`}
            </span>
          </button>
        </div>
      </div>

      {notice ? (
        <div className={css.notice} role="status" data-testid="bulk-cleanup-notice">
          {notice}
        </div>
      ) : null}

      {error ? (
        <div className={css.error} role="alert" data-testid="bulk-cleanup-error">
          <span>{error}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => void fetchCleanup()}>
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className={css.emptyCard}>Loading Bulk Clean-up groups…</div>
      ) : groups.length === 0 ? (
        <div className={css.emptyCard} data-testid="bulk-cleanup-empty">
          No emails are queued for Bulk Clean-up right now.
        </div>
      ) : (
        <div className={css.groupList} data-testid="bulk-cleanup-groups">
          {groups.map((group) => {
            const groupIds = group.items.map((i) => i.id)
            const allChecked = groupIds.length > 0 && groupIds.every((id) => selectedIds.has(id))
            const someChecked = groupIds.some((id) => selectedIds.has(id))
            return (
              <div
                key={`${group.sender_domain}:${group.sender}`}
                className={css.groupCard}
                data-testid={`bulk-group-${group.sender_domain}`}
              >
                <div className={css.groupHeader}>
                  <div className={css.groupHeaderLeft}>
                    <input
                      type="checkbox"
                      className={css.checkbox}
                      aria-label={`Select all from ${group.sender}`}
                      checked={allChecked}
                      ref={(el) => {
                        if (el) el.indeterminate = !allChecked && someChecked
                      }}
                      onChange={() => toggleGroup(group)}
                    />
                    <span className={css.groupSender}>{group.sender}</span>
                    <span className={css.groupDomain}>({group.sender_domain})</span>
                    {group.trusted_sender ? (
                      <span className={css.amberBadge}>
                        <Icon name="alert" size={11} />
                        <span>Trusted sender</span>
                      </span>
                    ) : null}
                  </div>
                  <span className={css.groupCount}>{group.items.length}</span>
                </div>

                <ul className={css.rowList}>
                  {group.items.map((item) => {
                    const isChecked = selectedIds.has(item.id)
                    const lowConf = item.confidence !== null && item.confidence < LOW_CONFIDENCE_THRESHOLD
                    return (
                      <li key={item.id} className={css.row} data-testid={`bulk-row-${item.id}`}>
                        <div className={css.rowLeft}>
                          <input
                            type="checkbox"
                            className={css.checkbox}
                            aria-label={`Select ${item.title}`}
                            checked={isChecked}
                            disabled={!isChecked && selectedCount >= MAX_BULK_CLEANUP_SWEEP}
                            onChange={() => toggleItem(item.id)}
                          />
                          <div className={css.rowBody}>
                            <span className={css.rowTitle}>{item.title}</span>
                            <div className={css.rowMeta}>
                              <span className={css.dispositionPill}>
                                {dispositionLabel(item.proposed_disposition)}
                              </span>
                              {item.received_at ? (
                                <time dateTime={item.received_at}>{formatLocalTime(item.received_at)}</time>
                              ) : null}
                              {item.has_attachments ? (
                                <span className={css.amberBadge} data-testid={`bulk-warn-attach-${item.id}`}>
                                  <Icon name="paperclip" size={11} />
                                  <span>Has attachment</span>
                                </span>
                              ) : null}
                              {lowConf ? (
                                <span className={css.amberBadge} data-testid={`bulk-warn-conf-${item.id}`}>
                                  <Icon name="alert" size={11} />
                                  <span>Low confidence ({Math.round((item.confidence ?? 0) * 100)}%)</span>
                                </span>
                              ) : null}
                              {item.trusted_sender ? (
                                <span className={css.amberBadge} data-testid={`bulk-warn-trusted-${item.id}`}>
                                  <Icon name="alert" size={11} />
                                  <span>Trusted sender</span>
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </div>

                        <div className={css.rowActions}>
                          <button
                            type="button"
                            className={css.keepBtn}
                            disabled={busy || rescuingId === item.id}
                            data-testid={`bulk-keep-${item.id}`}
                            onClick={() => void handleKeepInInbox(item)}
                          >
                            <Icon name="inbox" size={12} />
                            <span>{rescuingId === item.id ? 'Keeping…' : 'Keep in Inbox'}</span>
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          })}
        </div>
      )}

      {undoBanner ? (
        <div
          className={css.undoToast}
          role="region"
          aria-label="Undo bulk clean-up"
          data-testid="bulk-cleanup-undo-toast"
        >
          <span>
            Moved {undoBanner.mailIds.length} {undoBanner.mailIds.length === 1 ? 'email' : 'emails'} to Bin ({undoBanner.secondsLeft}s)
          </span>
          <button
            type="button"
            className={css.undoBtn}
            disabled={busy}
            data-testid="bulk-cleanup-undo-btn"
            onClick={() => void handleUndoSweep()}
          >
            Undo
          </button>
        </div>
      ) : null}
    </section>
  )
}
