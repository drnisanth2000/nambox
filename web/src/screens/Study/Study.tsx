// GB6 Study screen mounting the 3-way blinded EngineCards and Workspace ContextCardsPanel.
import { useEffect, useRef, useState } from 'react'
import type { MailChoice } from '../../api/contract'
import {
  decideThreeWayStudy,
  fetchContextCards,
  fetchRouterStatus,
  fetchStudyScorecard,
  fetchThreeWayCard,
  saveContextCard,
  type OptionLabel,
  type RouterApiClientOptions,
  type RouterStatusSnapshot,
  type SaveContextCardRequest,
  type ThreeWayScorecard,
  type ThreeWayStudyCard,
  type WorkspaceContextCard,
} from '../../api/router'
import { ContextCardsPanel, EngineCards } from '../../components/EngineCards'

export interface StudyProps {
  mailId?: string
  apiOptions?: RouterApiClientOptions
  initialStatus?: RouterStatusSnapshot | null
  initialCard?: ThreeWayStudyCard | null
  initialScorecard?: ThreeWayScorecard | null
  initialContextCards?: WorkspaceContextCard[]
  onSaveContextCard?: (input: SaveContextCardRequest) => Promise<WorkspaceContextCard>
  onDecide?: (choice: MailChoice, chosenOption: OptionLabel | 'custom') => Promise<ThreeWayStudyCard>
}

function decisionSignature(mailId: string, choice: MailChoice, chosenOption: OptionLabel | 'custom'): string {
  return JSON.stringify([mailId, chosenOption, choice.action ?? null, [...choice.tags].sort()])
}

export function Study({
  mailId = 'study-active',
  apiOptions,
  initialStatus,
  initialCard,
  initialScorecard,
  initialContextCards,
  onSaveContextCard,
  onDecide,
}: StudyProps = {}) {
  const [status, setStatus] = useState<RouterStatusSnapshot | null>(initialStatus ?? null)
  const [card, setCard] = useState<ThreeWayStudyCard | null>(initialCard ?? null)
  const [scorecard, setScorecard] = useState<ThreeWayScorecard | null>(initialScorecard ?? null)
  const [contextCards, setContextCards] = useState<WorkspaceContextCard[]>(initialContextCards ?? [])
  const [busy, setBusy] = useState(false)
  const [decideError, setDecideError] = useState<string | null>(null)
  const pendingKey = useRef<{ sig: string; key: string } | null>(null)
  const mountedRef = useRef(true)
  const activeMailIdRef = useRef(mailId)
  activeMailIdRef.current = mailId

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setBusy(false)
    setDecideError(null)
  }, [mailId])

  useEffect(() => {
    let cancelled = false
    const tasks: Array<Promise<void>> = []
    if (initialStatus === undefined) {
      tasks.push(fetchRouterStatus(apiOptions).then((v) => { if (!cancelled) setStatus(v) }).catch(() => {}))
    }
    if (initialCard === undefined) {
      tasks.push(fetchThreeWayCard(mailId, apiOptions).then((v) => { if (!cancelled) setCard(v) }).catch(() => {}))
    }
    if (initialScorecard === undefined) {
      tasks.push(fetchStudyScorecard(apiOptions).then((v) => { if (!cancelled) setScorecard(v) }).catch(() => {}))
    }
    if (initialContextCards === undefined) {
      tasks.push(fetchContextCards(apiOptions).then((v) => { if (!cancelled) setContextCards(v) }).catch(() => {}))
    }
    void Promise.allSettled(tasks)
    return () => {
      cancelled = true
    }
  }, [mailId, initialStatus, initialCard, initialScorecard, initialContextCards])

  async function handleDecide(choice: MailChoice, chosenOption: OptionLabel | 'custom') {
    const reqMailId = mailId
    setBusy(true)
    setDecideError(null)
    const sig = decisionSignature(reqMailId, choice, chosenOption)
    const key = pendingKey.current?.sig === sig
      ? pendingKey.current.key
      : `three-way-${reqMailId}-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Date.now()}`
    pendingKey.current = { sig, key }
    try {
      const updated = onDecide
        ? await onDecide(choice, chosenOption)
        : await decideThreeWayStudy(reqMailId, choice, key, chosenOption, apiOptions)
      if (pendingKey.current?.key === key) {
        pendingKey.current = null
      }
      if (!mountedRef.current || activeMailIdRef.current !== reqMailId) return
      setCard(updated)
      if (!onDecide) {
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (nextScorecard && mountedRef.current && activeMailIdRef.current === reqMailId) {
          setScorecard(nextScorecard)
        }
      }
    } catch (err) {
      if (mountedRef.current && activeMailIdRef.current === reqMailId) {
        setDecideError(err instanceof Error ? err.message : 'Your decision could not be saved.')
      }
    } finally {
      if (mountedRef.current && activeMailIdRef.current === reqMailId) {
        setBusy(false)
      }
    }
  }

  async function handleSaveContext(input: SaveContextCardRequest): Promise<WorkspaceContextCard> {
    const saved = onSaveContextCard
      ? await onSaveContextCard(input)
      : await saveContextCard(input, apiOptions)
    setContextCards((prev) => {
      const idx = prev.findIndex((c) => c.workspace_key === saved.workspace_key)
      if (idx >= 0) {
        const copy = [...prev]
        copy[idx] = saved
        return copy
      }
      return [...prev, saved]
    })
    return saved
  }

  return (
    <div style={{ padding: 16, maxWidth: 1120, margin: '0 auto' }}>
      <h1 style={{ fontSize: 20, margin: '0 0 12px', color: 'var(--text)' }}>
        Smart Router &amp; 3-Way Study
      </h1>
      <div className="nb6-stack">
        {decideError ? (
          <div role="alert" className="nb6-alert" data-testid="study-decide-error">
            {decideError}
          </div>
        ) : null}
        <EngineCards
          status={status}
          card={card}
          scorecard={scorecard}
          busy={busy}
          onDecide={handleDecide}
        />
        <ContextCardsPanel cards={contextCards} onSave={handleSaveContext} />
      </div>
    </div>
  )
}
