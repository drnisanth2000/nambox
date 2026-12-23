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
  const [card, setCard] = useState<ThreeWayStudyCard | null>(
    initialCard && initialCard.mail_id === mailId ? initialCard : null,
  )
  const [scorecard, setScorecard] = useState<ThreeWayScorecard | null>(initialScorecard ?? null)
  const [contextCards, setContextCards] = useState<WorkspaceContextCard[]>(initialContextCards ?? [])
  const [loadingResources, setLoadingResources] = useState({
    status: false,
    card: false,
    scorecard: false,
    contextCards: false,
  })
  const [loadErrors, setLoadErrors] = useState<Partial<Record<'status' | 'card' | 'scorecard' | 'contextCards', string>>>({})
  const [retryNonce, setRetryNonce] = useState(0)
  const [busy, setBusy] = useState(false)
  const [decideError, setDecideError] = useState<string | null>(null)
  const pendingKey = useRef<{ sig: string; key: string; mailId: string } | null>(null)
  const mountedRef = useRef(true)
  const activeMailIdRef = useRef(mailId)
  activeMailIdRef.current = mailId
  const genRef = useRef({ status: 0, card: 0, scorecard: 0, contextCards: 0 })

  // Never display or submit a card that belongs to a different mailId.
  const activeCard = card?.mail_id === mailId
    ? card
    : initialCard?.mail_id === mailId
      ? initialCard
      : null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setBusy(false)
    setDecideError(null)
    setLoadErrors((prev) => ({ ...prev, card: undefined }))
    if (pendingKey.current && pendingKey.current.mailId !== mailId) {
      pendingKey.current = null
    }
    setCard(initialCard && initialCard.mail_id === mailId ? initialCard : null)
  }, [mailId, initialCard])

  useEffect(() => {
    let cancelled = false
    const needsStatus = initialStatus === undefined
    const needsCard = initialCard === undefined || initialCard?.mail_id !== mailId
    const needsScorecard = initialScorecard === undefined
    const needsContext = initialContextCards === undefined

    setLoadingResources({
      status: needsStatus,
      card: needsCard,
      scorecard: needsScorecard,
      contextCards: needsContext,
    })

    if (initialStatus !== undefined) setStatus(initialStatus)
    if (initialCard !== undefined && initialCard?.mail_id === mailId) setCard(initialCard)
    if (initialScorecard !== undefined) setScorecard(initialScorecard)
    if (initialContextCards !== undefined) setContextCards(initialContextCards)

    const tasks: Array<Promise<void>> = []
    if (needsStatus) {
      const g = ++genRef.current.status
      tasks.push(
        fetchRouterStatus(apiOptions)
          .then((v) => {
            if (cancelled || genRef.current.status !== g) return
            setStatus(v)
            setLoadErrors((prev) => ({ ...prev, status: undefined }))
          })
          .catch((err) => {
            if (cancelled || genRef.current.status !== g) return
            setLoadErrors((prev) => ({
              ...prev,
              status: err instanceof Error ? err.message : 'Could not load router status.',
            }))
          })
          .finally(() => {
            if (!cancelled && genRef.current.status === g) {
              setLoadingResources((prev) => ({ ...prev, status: false }))
            }
          }),
      )
    }
    if (needsCard) {
      const g = ++genRef.current.card
      const reqMailId = mailId
      tasks.push(
        fetchThreeWayCard(reqMailId, apiOptions)
          .then((v) => {
            if (cancelled || genRef.current.card !== g || activeMailIdRef.current !== reqMailId) return
            setCard(v.mail_id === reqMailId ? v : null)
            setLoadErrors((prev) => ({ ...prev, card: undefined }))
          })
          .catch((err) => {
            if (cancelled || genRef.current.card !== g || activeMailIdRef.current !== reqMailId) return
            setLoadErrors((prev) => ({
              ...prev,
              card: err instanceof Error ? err.message : 'Could not load study card.',
            }))
          })
          .finally(() => {
            if (!cancelled && genRef.current.card === g) {
              setLoadingResources((prev) => ({ ...prev, card: false }))
            }
          }),
      )
    }
    if (needsScorecard) {
      const g = ++genRef.current.scorecard
      tasks.push(
        fetchStudyScorecard(apiOptions)
          .then((v) => {
            if (cancelled || genRef.current.scorecard !== g) return
            setScorecard(v)
            setLoadErrors((prev) => ({ ...prev, scorecard: undefined }))
          })
          .catch((err) => {
            if (cancelled || genRef.current.scorecard !== g) return
            setLoadErrors((prev) => ({
              ...prev,
              scorecard: err instanceof Error ? err.message : 'Could not load study scorecard.',
            }))
          })
          .finally(() => {
            if (!cancelled && genRef.current.scorecard === g) {
              setLoadingResources((prev) => ({ ...prev, scorecard: false }))
            }
          }),
      )
    }
    if (needsContext) {
      const g = ++genRef.current.contextCards
      tasks.push(
        fetchContextCards(apiOptions)
          .then((v) => {
            if (cancelled || genRef.current.contextCards !== g) return
            setContextCards(v)
            setLoadErrors((prev) => ({ ...prev, contextCards: undefined }))
          })
          .catch((err) => {
            if (cancelled || genRef.current.contextCards !== g) return
            setLoadErrors((prev) => ({
              ...prev,
              contextCards: err instanceof Error ? err.message : 'Could not load context cards.',
            }))
          })
          .finally(() => {
            if (!cancelled && genRef.current.contextCards === g) {
              setLoadingResources((prev) => ({ ...prev, contextCards: false }))
            }
          }),
      )
    }
    void Promise.allSettled(tasks)
    return () => {
      cancelled = true
    }
  }, [mailId, initialStatus, initialCard, initialScorecard, initialContextCards, retryNonce])

  async function handleDecide(choice: MailChoice, chosenOption: OptionLabel | 'custom') {
    const reqMailId = mailId
    if (!activeCard || activeCard.mail_id !== reqMailId || activeCard.decided) return

    setBusy(true)
    setDecideError(null)
    const sig = decisionSignature(reqMailId, choice, chosenOption)

    // Before replacing a retry key after an uncertain failure, check if the server already saved a decision.
    if (!onDecide && pendingKey.current && pendingKey.current.mailId === reqMailId && pendingKey.current.sig !== sig) {
      const reconcileGen = ++genRef.current.card
      const latest = await fetchThreeWayCard(reqMailId, apiOptions).catch(() => null)
      if (!mountedRef.current || activeMailIdRef.current !== reqMailId) return
      if (latest && latest.mail_id === reqMailId && latest.decided) {
        pendingKey.current = null
        if (genRef.current.card === reconcileGen) {
          setCard(latest)
        }
        const sg = ++genRef.current.scorecard
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (nextScorecard && mountedRef.current && genRef.current.scorecard === sg) {
          setScorecard(nextScorecard)
        }
        if (mountedRef.current && activeMailIdRef.current === reqMailId) {
          setBusy(false)
        }
        return
      }
    }

    const key = pendingKey.current?.sig === sig
      ? pendingKey.current.key
      : `three-way-${reqMailId}-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Date.now()}`
    pendingKey.current = { sig, key, mailId: reqMailId }
    try {
      const updated = onDecide
        ? await onDecide(choice, chosenOption)
        : await decideThreeWayStudy(reqMailId, choice, key, chosenOption, apiOptions)
      if (pendingKey.current?.key === key) {
        pendingKey.current = null
      }
      if (!mountedRef.current || activeMailIdRef.current !== reqMailId) return
      genRef.current.card += 1
      setCard(updated)
      setLoadErrors((prev) => ({ ...prev, card: undefined }))
      if (!onDecide) {
        const sg = ++genRef.current.scorecard
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (nextScorecard && mountedRef.current && activeMailIdRef.current === reqMailId && genRef.current.scorecard === sg) {
          setScorecard(nextScorecard)
          setLoadErrors((prev) => ({ ...prev, scorecard: undefined }))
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
    // Invalidate any slower in-flight initial context-cards GET so it cannot clobber the saved card.
    genRef.current.contextCards += 1
    setLoadErrors((prev) => ({ ...prev, contextCards: undefined }))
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

  const anyLoading = loadingResources.status || loadingResources.card || loadingResources.scorecard || loadingResources.contextCards
  const errorMessages = [
    loadErrors.status,
    loadErrors.card,
    loadErrors.scorecard,
    loadErrors.contextCards,
  ].filter((m): m is string => Boolean(m))

  return (
    <div style={{ padding: 16, maxWidth: 1120, margin: '0 auto' }}>
      <h1 style={{ fontSize: 20, margin: '0 0 12px', color: 'var(--text)' }}>
        Smart Router &amp; 3-Way Study
      </h1>
      <div className="nb6-stack">
        {anyLoading ? (
          <div role="status" className="nb6-muted" data-testid="study-loading">
            Loading study data…
          </div>
        ) : null}
        {errorMessages.length > 0 ? (
          <div role="alert" className="nb6-alert" data-testid="study-load-error" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span>{errorMessages.join(' ')}</span>
            <button type="button" className="nb6-btn" onClick={() => setRetryNonce((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : null}
        {decideError ? (
          <div role="alert" className="nb6-alert" data-testid="study-decide-error">
            {decideError}
          </div>
        ) : null}
        <EngineCards
          status={status}
          card={activeCard}
          scorecard={scorecard}
          busy={busy}
          onDecide={handleDecide}
        />
        <ContextCardsPanel cards={contextCards} onSave={handleSaveContext} />
      </div>
    </div>
  )
}
