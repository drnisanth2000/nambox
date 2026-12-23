import { useCallback, useEffect, useRef, useState } from 'react'
import {
  dismissSpamRescueCandidate,
  fetchSpamRescue,
  proposeSpamRescue,
  type SpamRescueCandidate,
  type SpamRescueScanResult,
} from '../../api/guards'
import { GuardBanners } from './GuardBanners'

const REFRESH_INTERVAL_MS = 60_000

export interface InboxGuardBannerHostProps {
  refreshTick?: number
}

/**
 * Live production host mounting GB7 GuardBanners (Spam Rescue Watchdog pill) inside the
 * Inbox route via AppFrame (Qodo #04 / CR #33). Fails silently when the server does not
 * have Spam Rescue configured (501) or in stand-in mode.
 */
export function InboxGuardBannerHost({ refreshTick = 0 }: InboxGuardBannerHostProps) {
  const [scan, setScan] = useState<SpamRescueScanResult | null>(null)
  const [busyCandidateId, setBusyCandidateId] = useState<string | null>(null)
  const [proposalError, setProposalError] = useState<{
    message: string
    candidate: SpamRescueCandidate | null
  } | null>(null)
  const mountedRef = useRef(true)

  const loadScan = useCallback(async () => {
    try {
      const res = await fetchSpamRescue()
      if (mountedRef.current && res && Array.isArray(res.candidates)) {
        setScan(res)
      }
    } catch {
      // Quietly skip when Spam Rescue is not enabled (e.g. stand-in mode or 501).
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadScan()

    const onFocus = () => {
      void loadScan()
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void loadScan()
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void loadScan()
      }
    }, REFRESH_INTERVAL_MS)

    return () => {
      mountedRef.current = false
      clearInterval(timer)
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [loadScan, refreshTick])

  if (!scan || scan.candidates.every((c) => c.dismissed)) {
    return null
  }

  const handlePropose = async (candidate: SpamRescueCandidate) => {
    setBusyCandidateId(candidate.id)
    setProposalError(null)
    try {
      const proposal = await proposeSpamRescue(candidate)
      if (!mountedRef.current) return
      setScan((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          candidates: prev.candidates.map((c) =>
            c.id === candidate.id
              ? { ...c, proposal_id: proposal.id, action_hash: proposal.action_hash }
              : c,
          ),
        }
      })
    } catch (err) {
      if (!mountedRef.current) return
      const message =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : 'Could not create Spam Rescue approval proposal. Try refreshing the scan.'
      setProposalError({ message, candidate })
    } finally {
      if (mountedRef.current) {
        setBusyCandidateId(null)
      }
    }
  }

  const handleDismissCandidate = async (candidateId: string) => {
    try {
      await dismissSpamRescueCandidate(candidateId)
    } catch {
      // Optimistically hide locally even if backend cache already expired.
    }
    setScan((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        candidates: prev.candidates.map((c) =>
          c.id === candidateId ? { ...c, dismissed: true } : c,
        ),
      }
    })
  }

  return (
    <div style={{ marginBottom: 10 }}>
      <GuardBanners
        spamRescue={scan}
        busySpamCandidateId={busyCandidateId}
        onProposeSpamRescue={handlePropose}
        onDismissSpamCandidate={handleDismissCandidate}
      />
      {proposalError && (
        <div
          role="alert"
          data-testid="spam-rescue-proposal-error"
          style={{
            marginTop: 6,
            padding: '8px 12px',
            borderRadius: 8,
            border: '1px solid var(--danger, #c43d3d)',
            background: 'var(--danger-soft, #fdf2f2)',
            color: 'var(--danger-ink, #8b1e1e)',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span>{proposalError.message}</span>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            {proposalError.candidate && (
              <button
                type="button"
                data-testid="spam-rescue-error-retry"
                onClick={() => {
                  const target = proposalError.candidate
                  if (target) void handlePropose(target)
                }}
                disabled={busyCandidateId !== null}
                style={{
                  fontSize: 12,
                  padding: '2px 8px',
                  borderRadius: 6,
                  border: '1px solid currentColor',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              data-testid="spam-rescue-error-refresh"
              onClick={() => {
                setProposalError(null)
                void loadScan()
              }}
              style={{
                fontSize: 12,
                padding: '2px 8px',
                borderRadius: 6,
                border: '1px solid currentColor',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              Refresh
            </button>
          </span>
        </div>
      )}
    </div>
  )
}

