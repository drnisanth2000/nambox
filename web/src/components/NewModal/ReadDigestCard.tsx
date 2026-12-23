// GB8 (V2-18, V2-25): Ephemeral Read & Digest card with 3-5 readable bullet pointers
// and 1-click Ignore & Bin (zero retained body/summary/digest; deterministically flushes cache).
import { useEffect, useState } from 'react'
import {
  ignoreAndBinDigest,
  type EphemeralReadDigest,
  type IgnoreAndBinResponse,
} from '../../api/workflows'
import './NewModal.css'

export interface ReadDigestCardProps {
  digest: EphemeralReadDigest
  onIgnoreAndBin?: (recordId: string) => Promise<IgnoreAndBinResponse>
  onExpired?: (recordId: string) => void
}

function isDigestExpired(expiresAt: string): boolean {
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) && ms <= Date.now()
}

export function ReadDigestCard({ digest, onIgnoreAndBin, onExpired }: ReadDigestCardProps) {
  const [binning, setBinning] = useState(false)
  const [binned, setBinned] = useState(false)
  const [expired, setExpired] = useState(() => isDigestExpired(digest.expires_at))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const expiresMs = Date.parse(digest.expires_at)
    if (!Number.isFinite(expiresMs)) {
      setExpired(false)
      return
    }
    const remaining = expiresMs - Date.now()
    if (remaining <= 0) {
      setExpired(true)
      onExpired?.(digest.record_id)
      return
    }
    setExpired(false)
    const timer = setTimeout(() => {
      setExpired(true)
      onExpired?.(digest.record_id)
    }, remaining)
    return () => clearTimeout(timer)
  }, [digest.record_id, digest.expires_at, onExpired])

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

      {binned ? (
        <div role="status" className="nb-alert-ok" data-testid="ignore-and-bin-status">
          Digest flushed from memory. Proposed Ignore &amp; Bin (zero body or summary retained).
        </div>
      ) : expired ? (
        <div role="status" className="nb-alert-ok" data-testid="digest-expired-status">
          Ephemeral digest expired and cleared from memory.
        </div>
      ) : (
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
      )}

      {error && (
        <div role="alert" className="nb-alert-error">
          {error}
        </div>
      )}
    </section>
  )
}
