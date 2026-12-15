// The side-by-side study for one mail (decisions 228, 229). Who made each suggestion stays hidden
// until the owner has chosen; on a mail in the hidden tenth the suggestions themselves stay hidden too.
import { useRef, useState } from 'react'
import type { FacetOption, MailChoice, StudyCard } from '../../api/contract'
import { ApiError } from '../../api/errors'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ACTION_KEYS, actionLabel, describeChoice, newKey, OUTCOME_LABEL, SOURCE_LABEL } from './describe'
import css from './Inbox.module.css'

export function StudyPanel({ mailId, tagOptions }: { mailId: string; tagOptions: FacetOption[] }) {
  const api = useApi()
  const card = useApiData((a) => a.getStudyCard(mailId), [mailId])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The saved card from the write itself, so the buttons never come back while the list reloads.
  const [saved, setSaved] = useState<StudyCard | null>(null)
  // A key whose answer was lost: the next click reuses it, so a choice that did save is not sent twice.
  const pendingKey = useRef<{ mailId: string; key: string; choice: MailChoice } | null>(null)

  if (card.status === 'error') return <p className={css.error}>The study card could not load.</p>
  const fresh = card.data && card.data.mail_id === mailId ? card.data : null
  const c: StudyCard | null = saved && saved.mail_id === mailId && !fresh?.decided ? saved : fresh
  if (!c || !c.in_study) return null

  async function decide(choice: MailChoice) {
    setBusy(true)
    setError(null)
    let pending = pendingKey.current?.mailId === mailId ? pendingKey.current : null
    if (pending && !sameChoice(pending.choice, choice)) {
      // A different choice after a lost answer: first ask whether the earlier one was saved. If it was,
      // show it; replaying its key would only return the old choice, never save this one.
      try {
        const latest = await api.getStudyCard(mailId)
        if (latest.decided) {
          pendingKey.current = null
          setSaved(latest)
          setError('Your earlier choice had already been saved.')
          setBusy(false)
          return
        }
        pending = null // the earlier choice never landed: this one gets a key of its own
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Your choice was not saved.')
        setBusy(false)
        return
      }
    }
    const key = pending?.key ?? newKey()
    pendingKey.current = { mailId, key, choice }
    try {
      setSaved(await callWrite((k) => api.decideStudyMail(mailId, choice, k), { newKey: () => key }))
      pendingKey.current = null
      setBusy(false)
    } catch (e) {
      if (e instanceof ApiError) pendingKey.current = null
      setError(e instanceof Error ? e.message : 'Your choice was not saved.')
      setBusy(false)
    }
  }

  return (
    <section aria-label="Side-by-side suggestions">
      <div className={css.cardLabel}>SIDE BY SIDE</div>
      {c.decided ? (
        <p className={css.note}>{c.outcome ? OUTCOME_LABEL[c.outcome] : 'Your choice is saved.'}</p>
      ) : c.proposals === null ? (
        <p className={css.note}>
          This mail is in the hidden tenth. Make your own choice first; the two suggestions appear after.
        </p>
      ) : (
        <p className={css.note}>Pick the better suggestion, or make your own. Who suggested each is shown after you choose.</p>
      )}

      {c.proposals ? (
        <div className={css.cards}>
          {c.proposals.map((p) => (
            <div key={p.position} className={css.card} data-testid={`suggestion-${p.position}`}>
              <div className={css.cardLabel}>{p.label.toUpperCase()}</div>
              <div>{describeChoice(p.choice)}</div>
              {p.source ? <div className={css.source}>{SOURCE_LABEL[p.source]}</div> : null}
              {c.decided ? null : (
                <button type="button" className={css.button} disabled={busy} onClick={() => void decide(p.choice)}>
                  Choose {p.label}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {c.decided ? null : <OwnChoice tagOptions={tagOptions} busy={busy} onDecide={decide} />}
      {error ? <p role="alert" className={css.error}>{error}</p> : null}
    </section>
  )
}

function OwnChoice({ tagOptions, busy, onDecide }: {
  tagOptions: FacetOption[]; busy: boolean; onDecide: (c: MailChoice) => Promise<void> }) {
  const [tags, setTags] = useState<string[]>([])
  const [action, setAction] = useState<MailChoice['action']>(null)
  const toggle = (key: string) => setTags((t) => (t.includes(key) ? t.filter((k) => k !== key) : [...t, key]))

  return (
    <form className={css.own} aria-label="Your own choice"
      onSubmit={(e) => { e.preventDefault(); void onDecide({ tags, action }) }}>
      <fieldset>
        <legend>Workspaces</legend>
        {tagOptions.map((o) => (
          <label key={o.key}>
            <input type="checkbox" checked={tags.includes(o.key)} onChange={() => toggle(o.key)} /> {o.label}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>What to do</legend>
        {ACTION_KEYS.map((a) => (
          <label key={a}>
            <input type="radio" name="own-action" checked={action === a} onChange={() => setAction(a)} /> {actionLabel(a)}
          </label>
        ))}
      </fieldset>
      <div>
        <button type="submit" className={`${css.button} ${css.primary}`} disabled={busy || action === null}>
          Save my choice
        </button>
      </div>
    </form>
  )
}

/** Two choices are the same when their tags (in any order) and their action match. */
function sameChoice(a: MailChoice, b: MailChoice): boolean {
  return JSON.stringify([[...a.tags].sort(), a.action]) === JSON.stringify([[...b.tags].sort(), b.action])
}
