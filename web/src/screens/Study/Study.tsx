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
  const pendingKeysRef = useRef<Map<string, { sig: string; key: string }>>(new Map())
  const mountedRef = useRef(true)
  const activeMailIdRef = useRef(mailId)
  activeMailIdRef.current = mailId
  const genRef = useRef({ status: 0, card: 0, scorecard: 0, contextCards: 0 })
  const loadingRef = useRef(loadingResources)
  loadingRef.current = loadingResources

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

  // Sync changed initial* props independently from retryNonce so clicking Retry never clobbers saved mutations.
  useEffect(() => {
    if (initialStatus !== undefined) setStatus(initialStatus)
  }, [initialStatus])

  useEffect(() => {
    if (initialScorecard !== undefined) setScorecard(initialScorecard)
  }, [initialScorecard])

  useEffect(() => {
    if (initialContextCards !== undefined) setContextCards(initialContextCards)
  }, [initialContextCards])

  useEffect(() => {
    setBusy(false)
    setDecideError(null)
    setLoadErrors((prev) => ({ ...prev, card: undefined }))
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
    const existingPending = pendingKeysRef.current.get(reqMailId)

    // Before replacing a retry key after an uncertain failure, check if the server already saved a decision.
    if (!onDecide && existingPending && existingPending.sig !== sig) {
      const reconcileGen = ++genRef.current.card
      const latest = await fetchThreeWayCard(reqMailId, apiOptions).catch(() => null)
      if (!mountedRef.current || activeMailIdRef.current !== reqMailId) return
      if (latest && latest.mail_id === reqMailId && latest.decided) {
        pendingKeysRef.current.delete(reqMailId)
        if (genRef.current.card === reconcileGen) {
          setCard(latest)
          setLoadingResources((prev) => ({ ...prev, card: false }))
        }
        const sg = ++genRef.current.scorecard
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (mountedRef.current && genRef.current.scorecard === sg) {
          if (nextScorecard) setScorecard(nextScorecard)
          setLoadingResources((prev) => ({ ...prev, scorecard: false }))
        }
        if (mountedRef.current && activeMailIdRef.current === reqMailId) {
          setBusy(false)
        }
        return
      }
    }

    const key = existingPending?.sig === sig
      ? existingPending.key
      : `three-way-${reqMailId}-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Date.now()}`
    pendingKeysRef.current.set(reqMailId, { sig, key })
    try {
      const updated = onDecide
        ? await onDecide(choice, chosenOption)
        : await decideThreeWayStudy(reqMailId, choice, key, chosenOption, apiOptions)
      if (pendingKeysRef.current.get(reqMailId)?.key === key) {
        pendingKeysRef.current.delete(reqMailId)
      }
      if (!mountedRef.current || activeMailIdRef.current !== reqMailId) return
      genRef.current.card += 1
      setCard(updated)
      setLoadingResources((prev) => ({ ...prev, card: false }))
      setLoadErrors((prev) => ({ ...prev, card: undefined }))
      if (!onDecide) {
        const sg = ++genRef.current.scorecard
        const nextScorecard = await fetchStudyScorecard(apiOptions).catch(() => null)
        if (mountedRef.current && genRef.current.scorecard === sg) {
          if (nextScorecard && activeMailIdRef.current === reqMailId) {
            setScorecard(nextScorecard)
            setLoadErrors((prev) => ({ ...prev, scorecard: undefined }))
          }
          setLoadingResources((prev) => ({ ...prev, scorecard: false }))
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
    const wasLoading = loadingRef.current.contextCards
    const cg = ++genRef.current.contextCards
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
    if (wasLoading && !onSaveContextCard) {
      void fetchContextCards(apiOptions)
        .then((allCards) => {
          if (mountedRef.current && genRef.current.contextCards === cg) {
            setContextCards(allCards)
          }
        })
        .catch(() => {})
        .finally(() => {
          if (mountedRef.current && genRef.current.contextCards === cg) {
            setLoadingResources((prev) => ({ ...prev, contextCards: false }))
          }
        })
    } else {
      setLoadingResources((prev) => ({ ...prev, contextCards: false }))
    }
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
