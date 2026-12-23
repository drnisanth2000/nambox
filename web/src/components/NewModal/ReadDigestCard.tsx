// GB8 (V2-18, V2-25): Ephemeral Read & Digest card with 3-5 readable bullet pointers
// and 1-click Ignore & Bin (zero retained body/summary/digest; deterministically flushes cache).
import { useState } from 'react'
import {
  ignoreAndBinDigest,
  type EphemeralReadDigest,
  type IgnoreAndBinResponse,
} from '../../api/workflows'
import './NewModal.css'

export interface ReadDigestCardProps {
  digest: EphemeralReadDigest
  onIgnoreAndBin?: (recordId: string) => Promise<IgnoreAndBinResponse>
}

export function ReadDigestCard({ digest, onIgnoreAndBin }: ReadDigestCardProps) {
  const [binning, setBinning] = useState(false)
  const [binned, setBinned] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleIgnoreAndBin = async () => {
    setError(null)
    setBinning(true)
    try {
      if (onIgnoreAndBin) {
        await onIgnoreAndBin(digest.record_id)
      } else {
        await ignoreAndBinDigest(digest.record_id)
      }
      setBinned(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not propose Ignore & Bin.')
    } finally {
      setBinning(false)
    }
  }

  return (
    <section
      className="nb-digest-card"
      aria-label="Ephemeral Read & Digest"
      data-testid="read-digest-card"
    >
      <div className="nb-digest-card__header">
        <strong>Read &amp; Digest</strong>
        <span className="nb-digest-card__badge">
          Ephemeral · Not saved to Outbox or Memory
        </span>
      </div>

      {!binned ? (
        <>
          <ul className="nb-digest-card__list" data-testid="read-digest-bullets">
            {digest.bullets.slice(0, 5).map((bullet, idx) => (
              <li key={idx}>{bullet}</li>
            ))}
          </ul>

          <div>
            <button
              type="button"
              className="nb-btn-danger"
              onClick={handleIgnoreAndBin}
              disabled={binning}
              data-testid="ignore-and-bin-btn"
            >
              {binning ? 'Binning…' : 'Ignore & Bin'}
            </button>
          </div>
        </>
      ) : (
        <div role="status" className="nb-alert-ok" data-testid="ignore-and-bin-status">
          Digest flushed from memory. Proposed Ignore &amp; Bin (zero body or summary retained).
        </div>
      )}

      {error && (
        <div role="alert" className="nb-alert-error">
          {error}
        </div>
      )}
    </section>
  )
}
