// GB6 Study screen mounting the 3-way blinded EngineCards and Workspace ContextCardsPanel.
import { useEffect, useState } from 'react'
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

export function Study({
  mailId = 'study-active',
  apiOptions,
  initialStatus = null,
  initialCard = null,
  initialScorecard = null,
  initialContextCards,
  onSaveContextCard,
  onDecide,
}: StudyProps = {}) {
  const [status, setStatus] = useState<RouterStatusSnapshot | null>(initialStatus)
  const [card, setCard] = useState<ThreeWayStudyCard | null>(initialCard)
  const [scorecard, setScorecard] = useState<ThreeWayScorecard | null>(initialScorecard)
  const [contextCards, setContextCards] = useState<WorkspaceContextCard[]>(initialContextCards ?? [])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (initialStatus !== null || initialCard !== null || initialScorecard !== null || initialContextCards !== undefined) {
      return
    }
    let cancelled = false
    void Promise.allSettled([
      fetchRouterStatus(apiOptions),
      fetchThreeWayCard(mailId, apiOptions),
      fetchStudyScorecard(apiOptions),
      fetchContextCards(apiOptions),
    ]).then(([s, c, sc, ctx]) => {
      if (cancelled) return
      if (s.status === 'fulfilled') setStatus(s.value)
      if (c.status === 'fulfilled') setCard(c.value)
      if (sc.status === 'fulfilled') setScorecard(sc.value)
      if (ctx.status === 'fulfilled') setContextCards(ctx.value)
    })
    return () => {
      cancelled = true
    }
  }, [mailId])

  async function handleDecide(choice: MailChoice, chosenOption: OptionLabel | 'custom') {
    setBusy(true)
    try {
      const key = `three-way-${mailId}-${Date.now()}`
      const updated = onDecide
        ? await onDecide(choice, chosenOption)
        : await decideThreeWayStudy(mailId, choice, key, chosenOption, apiOptions)
      setCard(updated)
      if (!onDecide) {
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (nextScorecard) setScorecard(nextScorecard)
      }
    } finally {
      setBusy(false)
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
