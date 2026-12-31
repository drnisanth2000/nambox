// W2-D3 & V2-25: Side-by-side transient unlocked PDF preview panel.
// Never caches decrypted PDF bytes or blob URLs in SWR, localStorage, or disk.
// Deterministically calls URL.revokeObjectURL() in useEffect cleanup on unmount, document switch,
// close & wipe, logout, 401, or CF re-auth — never inside a setState updater.
import { useEffect, useRef, useState } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { Icon } from '../../app/icons'
import css from './Finance.module.css'

export interface TransientPdfPreviewProps {
  /** Changes whenever the user switches to a different invoice/statement — triggers immediate revoke & wipe. */
  documentKey: string
  attachmentName?: string
  passwordProtected?: boolean
  /** Optional transient PDF blob passed in-memory from parent or unlock flow. */
  pdfBlob?: Blob | null
  /** Human-readable summary lines shown when no decrypted PDF blob is loaded in RAM yet. */
  summaryLines?: readonly string[]
  serverPdfUnlockEnabled?: boolean
}

export function TransientPdfPreview({
  documentKey,
  attachmentName,
  passwordProtected = false,
  pdfBlob = null,
  summaryLines = [],
  serverPdfUnlockEnabled = false,
}: TransientPdfPreviewProps) {
  const [localBlob, setLocalBlob] = useState<Blob | null>(null)
  const [wipedParentBlob, setWipedParentBlob] = useState<Blob | null>(null)
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pdfBlobRef = useRef<Blob | null>(pdfBlob)
  pdfBlobRef.current = pdfBlob

  const effectiveParentBlob = pdfBlob && pdfBlob !== wipedParentBlob ? pdfBlob : null
  const activeBlob = localBlob ?? effectiveParentBlob

  // Clear local transient blob whenever the selected document changes.
  useEffect(() => {
    setLocalBlob(null)
    setWipedParentBlob(null)
  }, [documentKey])

  // Reset wiped marker when a brand-new parent pdfBlob identity arrives.
  useEffect(() => {
    setWipedParentBlob((prev) => (prev && prev !== pdfBlob ? null : prev))
  }, [pdfBlob])

  // Wipe both local and parent transient PDF state immediately on logout, 401, or CF Access re-auth (V2-25).
  // Setting activeBlob -> null deterministically triggers the objectUrl useEffect cleanup to revoke once.
  useEffect(() => {
    const wipe = () => {
      setLocalBlob(null)
      setWipedParentBlob(pdfBlobRef.current)
    }
    window.addEventListener('nambox:logout', wipe)
    window.addEventListener('nambox:unauthorized', wipe)
    window.addEventListener(CF_REAUTH_EVENT, wipe)
    return () => {
      window.removeEventListener('nambox:logout', wipe)
      window.removeEventListener('nambox:unauthorized', wipe)
      window.removeEventListener(CF_REAUTH_EVENT, wipe)
    }
  }, [])

  // Manage URL.createObjectURL / URL.revokeObjectURL lifecycle deterministically (pure cleanup, never in setState).
  useEffect(() => {
    if (!activeBlob || typeof URL.createObjectURL !== 'function') {
      setObjectUrl(null)
      return
    }
    const createdUrl = URL.createObjectURL(activeBlob)
    setObjectUrl(createdUrl)
    return () => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdUrl)
      }
      setObjectUrl((prev) => (prev === createdUrl ? null : prev))
    }
  }, [activeBlob, documentKey])

  const handleSelectLocalPdf = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setWipedParentBlob(null)
    setLocalBlob(file)
  }

  const handleCloseAndWipe = () => {
    setLocalBlob(null)
    setWipedParentBlob(pdfBlobRef.current)
  }

  return (
    <aside className={css.pdfCard} aria-label="Transient PDF preview" data-testid="finance-pdf-preview">
      <div className={css.pdfHeader}>
        <span className={css.pdfTitle}>
          <Icon name="file" size={15} />
          <span>Unlocked PDF Preview</span>
        </span>
        <span className={css.pdfBadge} data-testid="finance-pdf-memory-badge">
          <Icon name="shield" size={12} />
          <span>RAM only · auto-wiped</span>
        </span>
      </div>

      {attachmentName ? (
        <div className={css.metaRow} style={{ marginTop: 0 }}>
          <span>{attachmentName}</span>
          {passwordProtected ? (
            <span className={`${css.checkPill} ${css.checkWarn}`}>
              <Icon name="lock" size={11} />
              <span>Password protected</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {objectUrl ? (
        <>
          <iframe
            title={`PDF preview for ${attachmentName ?? 'selected document'}`}
            src={objectUrl}
            className={css.pdfFrame}
            data-testid="finance-pdf-iframe"
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className={css.secondaryBtn}
              data-testid="finance-pdf-clear-btn"
              onClick={handleCloseAndWipe}
            >
              <Icon name="close" size={13} />
              <span>Close &amp; wipe preview</span>
            </button>
          </div>
        </>
      ) : (
        <div className={css.pdfPlaceholder} data-testid="finance-pdf-placeholder">
          <Icon name={passwordProtected ? 'lock' : 'file'} size={24} />
          <strong>
            {passwordProtected
              ? 'Password-protected PDF'
              : 'No unlocked PDF loaded in memory'}
          </strong>
          <p style={{ margin: 0, maxWidth: 320 }}>
            {passwordProtected
              ? (serverPdfUnlockEnabled
                ? 'Server in-memory PDF unlock is enabled. Unlock via Mac Helper or load a local unlocked copy for transient side-by-side review.'
                : 'Unlock on your Mac Helper (default) or load a local unlocked PDF transiently to verify line items side-by-side.')
              : 'Load a local unlocked PDF transiently for side-by-side verification. Bytes are never cached to disk, SWR, or browser storage.'}
          </p>
          {summaryLines.length > 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-3, #7488A0)', marginTop: 4 }}>
              {summaryLines.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.pdf"
            style={{ display: 'none' }}
            data-testid="finance-pdf-file-input"
            onChange={handleSelectLocalPdf}
          />
          <button
            type="button"
            className={css.secondaryBtn}
            data-testid="finance-pdf-load-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="eye" size={13} />
            <span>Load transient PDF preview</span>
          </button>
        </div>
      )}
    </aside>
  )
}
