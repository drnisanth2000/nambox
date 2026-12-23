import { useEffect, useState } from 'react'
import {
  dismissSpamRescueCandidate,
  fetchSpamRescue,
  proposeSpamRescue,
  type SpamRescueCandidate,
  type SpamRescueScanResult,
} from '../../api/guards'
import { GuardBanners } from './GuardBanners'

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

  useEffect(() => {
    let cancelled = false
    fetchSpamRescue()
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.candidates)) {
          setScan(res)
        }
      })
      .catch(() => {
        // Quietly skip when Spam Rescue is not enabled (e.g. stand-in mode or 501).
      })
    return () => {
      cancelled = true
    }
  }, [refreshTick])

  if (!scan || scan.candidates.every((c) => c.dismissed)) {
    return null
  }

  const handlePropose = async (candidate: SpamRescueCandidate) => {
    setBusyCandidateId(candidate.id)
    try {
      const proposal = await proposeSpamRescue(candidate)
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
    } finally {
      setBusyCandidateId(null)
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
    </div>
  )
}
