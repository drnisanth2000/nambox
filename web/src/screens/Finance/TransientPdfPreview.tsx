// W2-D3 & V2-25: Side-by-side transient unlocked PDF preview panel.
// Security (CWE-79): Validates %PDF- magic header before creating an object URL, re-wraps bytes strictly
// as `application/pdf` so active HTML/SVG payloads can never execute in-origin, and sandboxes the iframe.
// Never caches decrypted PDF bytes or blob URLs in SWR, localStorage, or disk.
// Deterministically calls URL.revokeObjectURL() in useEffect cleanup on unmount, document switch,
// close & wipe, logout, 401, CF re-auth, record erasure, or device revocation.
import { useEffect, useRef, useState } from 'react'
import { FINANCE_WIPE_EVENTS } from '../../api/finance'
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

async function hasPdfMagicHeader(blob: Blob): Promise<boolean> {
  try {
    if (blob.size < 4) return false
    const slice = blob.slice(0, 5)
    let bytes: Uint8Array
    if (typeof slice.arrayBuffer === 'function') {
      bytes = new Uint8Array(await slice.arrayBuffer())
    } else if (typeof FileReader !== 'undefined') {
      const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as ArrayBuffer)
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(slice)
      })
      bytes = new Uint8Array(buf)
    } else {
      return false
    }
    // Check ASCII "%PDF" (0x25 0x50 0x44 0x46)
    return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
  } catch {
    return false
  }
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
  const [previewError, setPreviewError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pdfBlobRef = useRef<Blob | null>(pdfBlob)
  pdfBlobRef.current = pdfBlob

  const effectiveParentBlob = pdfBlob && pdfBlob !== wipedParentBlob ? pdfBlob : null
  const activeBlob = localBlob ?? effectiveParentBlob

  // Clear local transient blob whenever the selected document changes.
  useEffect(() => {
    setLocalBlob(null)
    setWipedParentBlob(null)
    setPreviewError(null)
  }, [documentKey])

  // Reset wiped marker when a brand-new parent pdfBlob identity arrives.
  useEffect(() => {
    setWipedParentBlob((prev) => (prev && prev !== pdfBlob ? null : prev))
  }, [pdfBlob])

  // Wipe both local and parent transient PDF state immediately on logout, 401, CF re-auth, record erase, or device revoke (V2-25).
  useEffect(() => {
    const wipe = () => {
      setLocalBlob(null)
      setWipedParentBlob(pdfBlobRef.current)
      setPreviewError(null)
    }
    for (const ev of FINANCE_WIPE_EVENTS) {
      window.addEventListener(ev, wipe)
    }
    return () => {
      for (const ev of FINANCE_WIPE_EVENTS) {
        window.removeEventListener(ev, wipe)
      }
    }
  }, [])

  // Validate %PDF magic header, re-wrap strictly as application/pdf, and manage URL.revokeObjectURL deterministically.
  useEffect(() => {
    if (!activeBlob || typeof URL.createObjectURL !== 'function') {
      setObjectUrl(null)
      return
    }
    let cancelled = false
    let createdUrl: string | null = null

    void hasPdfMagicHeader(activeBlob).then((isPdf) => {
      if (cancelled) return
      if (!isPdf) {
        setObjectUrl(null)
        setPreviewError('Blocked non-PDF file: only valid PDF documents (%PDF header) can be previewed.')
        return
      }
      setPreviewError(null)
      // Re-wrap as strict application/pdf so HTML/SVG MIME types can never execute in the app origin (CWE-79).
      const safePdfBlob = new Blob([activeBlob], { type: 'application/pdf' })
      createdUrl = URL.createObjectURL(safePdfBlob)
      setObjectUrl(createdUrl)
    })

    return () => {
      cancelled = true
      if (createdUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdUrl)
      }
      const revoked = createdUrl
      setObjectUrl((prev) => (revoked && prev === revoked ? null : prev))
    }
  }, [activeBlob, documentKey])

  const handleSelectLocalPdf = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setPreviewError(null)
    setWipedParentBlob(null)
    setLocalBlob(file)
  }

  const handleCloseAndWipe = () => {
    setLocalBlob(null)
    setWipedParentBlob(pdfBlobRef.current)
    setPreviewError(null)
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

      {previewError ? (
        <div role="alert" className={css.errorBanner} data-testid="finance-pdf-error">
          <span>{previewError}</span>
        </div>
      ) : null}

      {objectUrl ? (
        <>
          <iframe
            title={`PDF preview for ${attachmentName ?? 'selected document'}`}
            src={objectUrl}
            sandbox=""
            referrerPolicy="no-referrer"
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
