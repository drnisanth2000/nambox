// E5: the Clean-up list (design §6, round 97, decision 226).
// One approval moves only the ticked mails to Gmail Trash (recoverable for 30 days, never delete forever),
// bound to the exact batch hash shown on screen. Undo is its own outside action with its own approval.
import { useEffect, useMemo, useState } from 'react'
import type { ActionProposal, NamBoxApi, RecordView } from '../../api/contract'
import { actionHash } from '../../api/hash'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Cleanup.module.css'

/** Every page of mail, until the cursor runs out. A cursor seen twice stops the loop rather than spin. */
async function loadMail(api: NamBoxApi): Promise<RecordView[]> {
  const rows: RecordView[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const result = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor })
    rows.push(...result.rows)
    cursor = result.next_cursor
    if (cursor !== null && seen.has(cursor)) throw new Error('The mail list repeated a page')
    if (cursor !== null) seen.add(cursor)
  } while (cursor)
  return rows
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function mailIdsOf(action: ActionProposal): string[] {
  const raw = action.params.mail_ids
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
}

function undoesIdOf(action: ActionProposal): string | null {
  return typeof action.params.undoes_action_id === 'string' ? action.params.undoes_action_id : null
}

function formatDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : ''
}

function mailCountLabel(count: number): string {
  return count === 1 ? '1 mail' : `${count} mails`
}

export function Cleanup() {
  const api = useApi()
  const mail = useApiData(loadMail, [])
  const actions = useApiData((a) => a.listActionProposals({ include: 'all' }), [])
  const waitingActions = useApiData((a) => a.listActionProposals(), [])
  const killSwitch = useApiData((a) => a.getKillSwitch(), [])

  const [initialized, setInitialized] = useState(false)
  const [tickedIds, setTickedIds] = useState<string[]>([])
  const [hashState, setHashState] = useState<{ idsKey: string; hash: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const allMails = useMemo(() => mail.data ?? [], [mail.data])
  const allActions = useMemo(() => actions.data ?? [], [actions.data])
  const pendingActions = useMemo(() => waitingActions.data ?? [], [waitingActions.data])

  const mailById = useMemo(() => new Map(allMails.map((m) => [m.id, m])), [allMails])

  const committedTrashes = useMemo(
    () => allActions.filter((a) => a.action_type === 'mail.trash_batch' && a.outcome === 'committed'),
    [allActions],
  )

  const undoneTrashIds = useMemo(() => {
    const ids = new Set<string>()
    for (const a of allActions) {
      if (a.action_type === 'mail.untrash_batch' && a.outcome === 'committed') {
        const target = undoesIdOf(a)
        if (target) ids.add(target)
      }
    }
    return ids
  }, [allActions])

  const pendingUntrashByTrashId = useMemo(() => {
    const batchMailKeys = new Map<string, string>()
    for (const batch of committedTrashes) {
      batchMailKeys.set(batch.id, [...mailIdsOf(batch)].sort().join('\0'))
    }
    const byTrash = new Map<string, ActionProposal>()
    for (const a of pendingActions) {
      if (a.action_type === 'mail.untrash_batch') {
        const target = undoesIdOf(a)
        const expectedKey = target ? batchMailKeys.get(target) : undefined
        const actualKey = [...mailIdsOf(a)].sort().join('\0')
        if (target && expectedKey !== undefined && actualKey === expectedKey && !byTrash.has(target)) {
          byTrash.set(target, a)
        }
      }
    }
    return byTrash
  }, [committedTrashes, pendingActions])

  const trashedByBatchIds = useMemo(() => {
    const ids = new Set<string>()
    for (const a of committedTrashes) {
      if (!undoneTrashIds.has(a.id)) {
        for (const id of mailIdsOf(a)) ids.add(id)
      }
    }
    return ids
  }, [committedTrashes, undoneTrashIds])

  const candidates = useMemo(
    () => allMails.filter((m) => !m.current.trashed && !trashedByBatchIds.has(m.id)),
    [allMails, trashedByBatchIds],
  )

  // Tick all initial candidates once on first load. Any mail that arrives later or is restored via
  // Undo stays unticked until the owner ticks it, so new mail is never swept into an existing batch.
  useEffect(() => {
    if (!initialized && mail.status === 'ready' && actions.status === 'ready') {
      setTickedIds(candidates.map((m) => m.id))
      setInitialized(true)
    }
  }, [initialized, mail.status, actions.status, candidates])

  const tickedSet = useMemo(() => new Set(tickedIds), [tickedIds])

  const activeTickedIds = useMemo(
    () => candidates.filter((m) => tickedSet.has(m.id)).map((m) => m.id).sort(),
    [candidates, tickedSet],
  )

  const idsKey = activeTickedIds.join('\0')

  useEffect(() => {
    if (activeTickedIds.length === 0) {
      setHashState(null)
      return
    }
    let current = true
    actionHash('mail.trash_batch', { mail_ids: activeTickedIds }).then((hash) => {
      if (current) setHashState({ idsKey, hash })
    })
    return () => {
      current = false
    }
  }, [idsKey, activeTickedIds])

  const shownHash = hashState && hashState.idsKey === idsKey ? hashState.hash : null
  const killSwitchOn = killSwitch.data?.on === true
  const killSwitchReady = killSwitch.status === 'ready'

  function toggleMail(id: string) {
    setTickedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  function tickAll() {
    setTickedIds(candidates.map((m) => m.id))
  }

  function untickAll() {
    setTickedIds([])
  }

  function retryLoads() {
    mail.reload()
    actions.reload()
    waitingActions.reload()
    killSwitch.reload()
  }

  async function moveTickedToTrash() {
    if (!shownHash || activeTickedIds.length === 0 || killSwitchOn || !killSwitchReady) return
    const idsToTrash = [...activeTickedIds]
    const hashToApprove = shownHash
    const rationale = `Move ${mailCountLabel(idsToTrash.length)} to Gmail Trash (recoverable for 30 days).`
    setBusy(true)
    setError(null)
    try {
      const existing = pendingActions.find(
        (a) => a.action_type === 'mail.trash_batch' && a.action_hash === hashToApprove,
      )
      const proposal =
        existing ??
        (await callWrite((k) =>
          api.createActionProposal('mail.trash_batch', { mail_ids: idsToTrash }, rationale, null, k),
        ))
      const approved = await callWrite((k) => api.approveAction(proposal.id, hashToApprove, k))
      if (approved.outcome === 'failed') {
        setError('Could not move ticked mail to Gmail Trash. Check Outbox for details.')
        return
      }
      setTickedIds((prev) => prev.filter((id) => !idsToTrash.includes(id)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not move ticked mail to Trash.')
    } finally {
      setBusy(false)
    }
  }

  async function proposeUndo(batch: ActionProposal) {
    const ids = [...mailIdsOf(batch)].sort()
    if (ids.length === 0) return
    const rationale = `Move ${mailCountLabel(ids.length)} back out of Gmail Trash.`
    setBusy(true)
    setError(null)
    try {
      await callWrite((k) =>
        api.createActionProposal('mail.untrash_batch', { mail_ids: ids, undoes_action_id: batch.id }, rationale, null, k),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not prepare the undo proposal.')
    } finally {
      setBusy(false)
    }
  }

  async function approveUndo(undoProposal: ActionProposal) {
    if (killSwitchOn || !killSwitchReady) return
    setBusy(true)
    setError(null)
    try {
      const approved = await callWrite((k) => api.approveAction(undoProposal.id, undoProposal.action_hash, k))
      if (approved.outcome === 'failed') {
        setError('Could not restore mail from Gmail Trash. Check Outbox for details.')
        return
      }
      const restoredIds = mailIdsOf(undoProposal)
      setTickedIds((prev) => prev.filter((id) => !restoredIds.includes(id)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not approve the undo proposal.')
    } finally {
      setBusy(false)
    }
  }

  async function cancelUndo(undoProposal: ActionProposal) {
    setBusy(true)
    setError(null)
    try {
      await callWrite((k) => api.refuseAction(undoProposal.id, 'not_wanted', '', k))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel the undo proposal.')
    } finally {
      setBusy(false)
    }
  }

  function describeBatchMails(ids: string[]): string {
    const titles = ids
      .map((id) => text(mailById.get(id)?.current.fields.title))
      .filter((t) => t !== '')
    return titles.length > 0 ? titles.join(', ') : mailCountLabel(ids.length)
  }

  return (
    <div>
      <ScreenHeader eyebrow="CLEAN-UP" title="Clean-up" />

      <div className={css.banner}>
        Moves ticked mail to Gmail Trash (recoverable). Gmail Trash keeps mail for 30 days. Clean-up never deletes mail
        forever, and only the exact ticked list shown here is included.
      </div>

      {killSwitchOn ? (
        <div role="status" className={`${css.banner} ${css.killSwitch}`}>
          The kill switch is on — outside actions wait until you turn it off.
        </div>
      ) : null}

      {mail.status === 'error' || actions.status === 'error' || killSwitch.status === 'error' || waitingActions.status === 'error' ? (
        <p role="alert" className={css.error}>
          Some clean-up data could not load.{' '}
          <button type="button" className={css.button} onClick={retryLoads}>Retry</button>
        </p>
      ) : null}

      {error ? <p role="alert" className={css.error}>{error}</p> : null}

      <section className={css.card} aria-label="Clean-up candidates">
        <div className={css.sectionLabel}>PROPOSED TO TRASH</div>

        <div className={css.toolbar}>
          <div className={css.summary}>
            {activeTickedIds.length} of {candidates.length} ticked
          </div>
          {candidates.length > 0 ? (
            <div className={css.toolbarActions}>
              <button type="button" className={css.button} onClick={tickAll} disabled={busy}>
                Tick all
              </button>
              <button type="button" className={css.button} onClick={untickAll} disabled={busy}>
                Untick all
              </button>
            </div>
          ) : null}
        </div>

        {mail.status === 'ready' && actions.status === 'ready' && candidates.length === 0 ? (
          <p className={css.note}>Nothing waiting to clean up.</p>
        ) : null}

        {candidates.length > 0 ? (
          <ul className={css.list} aria-label="Clean-up mail list">
            {candidates.map((m) => {
              const subject = text(m.current.fields.title) || '(no subject)'
              const sender = text(m.current.fields.sender)
              const date = formatDate(m.current.created_at)
              const checked = tickedSet.has(m.id)
              return (
                <li key={m.id}>
                  <label className={css.row}>
                    <input
                      type="checkbox"
                      className={css.checkbox}
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleMail(m.id)}
                    />
                    <span className={css.rowBody}>
                      <span className={css.title}>{subject}</span>
                      <div className={css.meta}>
                        {sender}
                        {sender && date ? ' · ' : ''}
                        {date}
                      </div>
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        ) : null}

        <div className={css.approvalBar}>
          <div className={css.hashBlock}>
            <div className={css.hashLabel}>Batch hash (binds exactly the ticked mails)</div>
            <code className={css.hash} data-testid="batch-hash">
              {activeTickedIds.length === 0 ? 'No mails ticked' : (shownHash ?? 'Computing…')}
            </code>
          </div>
          <button
            type="button"
            className={`${css.button} ${css.primary}`}
            disabled={busy || activeTickedIds.length === 0 || !shownHash || killSwitchOn || !killSwitchReady}
            onClick={() => void moveTickedToTrash()}
          >
            Move ticked to Trash
          </button>
        </div>
      </section>

      <section className={css.card} aria-label="Moved to Gmail Trash">
        <div className={css.sectionLabel}>MOVED TO GMAIL TRASH</div>
        {committedTrashes.length === 0 ? (
          <p className={css.note}>No clean-up batches moved to Trash yet.</p>
        ) : (
          <ul className={css.batchList}>
            {committedTrashes.map((batch) => {
              const ids = mailIdsOf(batch)
              const isUndone = undoneTrashIds.has(batch.id)
              const pendingUndo = pendingUntrashByTrashId.get(batch.id) ?? null
              return (
                <li key={batch.id} className={css.batchItem} data-testid="trashed-batch">
                  <div className={css.batchHeader}>
                    <div>
                      <div className={css.title}>{describeBatchMails(ids)}</div>
                      <div className={css.meta}>
                        {mailCountLabel(ids.length)} · Moved {formatDate(batch.decided_at ?? batch.created_at)} ·
                        Recoverable in Gmail Trash for 30 days
                      </div>
                    </div>
                    {isUndone ? (
                      <span className={css.statusOk}>Undone</span>
                    ) : pendingUndo ? null : (
                      <button
                        type="button"
                        className={css.button}
                        disabled={busy || waitingActions.status !== 'ready'}
                        onClick={() => void proposeUndo(batch)}
                      >
                        Undo
                      </button>
                    )}
                  </div>

                  {!isUndone && pendingUndo ? (
                    <div className={css.undoBox} data-testid="pending-undo">
                      <p className={css.note}>
                        Undo is its own outside action. Approving moves {mailCountLabel(mailIdsOf(pendingUndo).length)}{' '}
                        back out of Gmail Trash.
                      </p>
                      <div>
                        <div className={css.hashLabel}>Undo action hash</div>
                        <code className={css.hash} data-testid="undo-hash">{pendingUndo.action_hash}</code>
                      </div>
                      <div className={css.undoActions}>
                        <button
                          type="button"
                          className={`${css.button} ${css.primary}`}
                          disabled={busy || killSwitchOn || !killSwitchReady}
                          onClick={() => void approveUndo(pendingUndo)}
                        >
                          Approve undo
                        </button>
                        <button
                          type="button"
                          className={css.button}
                          disabled={busy}
                          onClick={() => void cancelUndo(pendingUndo)}
                        >
                          Cancel undo
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
