// GB5 (V2-10, V2-26): Unified Google Drive | Mac Folder | Both FilingPicker with
// live India FY badge, Permanent folder toggle, document-date naming preview,
// Downloads/Desktop blocklist warning, Mac IPC Select… button, and local-only password PDF note.
import { useEffect, useMemo, useState } from 'react'
import {
  buildClientFilingPreview,
  CA_CATEGORIES,
  DEFAULT_WORKSPACES,
  type FilingTarget,
} from '../../api/filing'
import './FilingPicker.css'

export interface FilingProposalDraft {
  target: FilingTarget
  workspace: string
  category: string
  permanent: boolean
  document_date: string
  entity: string
  doc_type: string
  short_ref: string
  folder: string
  file_name: string | null
  fy_folder: string | null
  password_protected: boolean
}

export interface FilingPickerChangeState extends FilingProposalDraft {
  valid: boolean
  error: string | null
}

export interface FilingPickerProps {
  initialTarget?: FilingTarget
  initialWorkspace?: string
  initialCategory?: string
  initialDocumentDate?: string
  initialEntity?: string
  initialDocType?: string
  initialShortRef?: string
  initialPasswordProtected?: boolean
  /** Optional list of valid workspace options (defaults to DEFAULT_WORKSPACES). */
  workspaces?: readonly string[]
  /** Live draft sync callback including validity/error state (never includes local PDF password). */
  onChange?: (draft: FilingPickerChangeState) => void
  /** Optional handler invoked with the validated proposal draft (never includes PDF password!). */
  onPropose?: (draft: FilingProposalDraft) => void | Promise<void>
  /** Optional custom submit button label (e.g. "Apply to filing draft" when embedded in ProposalCommandCenter). */
  submitLabel?: string
  /** Optional honest status message shown after clicking the submit button. */
  submitStatusMessage?: string
  /** Optional handler for "Open PDF" preview button on password-protected PDFs. */
  onOpenPdf?: () => void
  /** Whether Google Drive is connected (display badge only; omit when status is unknown). */
  driveConnected?: boolean
}

interface NamBoxPickFolderResult {
  canceled: boolean
  folder: string | null
}

interface NamBoxDesktopBridge {
  isDesktop?: boolean
  pickFilingFolder?: () => Promise<NamBoxPickFolderResult | null>
}

function getDesktopBridge(): NamBoxDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { namboxDesktop?: NamBoxDesktopBridge }).namboxDesktop
}

const TARGET_OPTIONS: { key: FilingTarget; label: string }[] = [
  { key: 'gdrive', label: 'Google Drive' },
  { key: 'mac', label: 'Local Drive' },
  { key: 'both', label: 'Both' },
]

export function FilingPicker({
  initialTarget = 'both',
  initialWorkspace = 'Personal',
  initialCategory = 'General',
  initialDocumentDate = '',
  initialEntity = '',
  initialDocType = '',
  initialShortRef = '',
  initialPasswordProtected = false,
  workspaces,
  onChange,
  onPropose,
  submitLabel = 'Propose Filing',
  submitStatusMessage,
  onOpenPdf,
  driveConnected,
}: FilingPickerProps = {}) {
  const workspaceOptions = useMemo(() => {
    const base = workspaces && workspaces.length > 0 ? [...workspaces] : [...DEFAULT_WORKSPACES]
    const init = initialWorkspace.trim()
    if (init && !base.includes(init)) base.unshift(init)
    return base
  }, [workspaces, initialWorkspace])

  const [target, setTarget] = useState<FilingTarget>(
    initialPasswordProtected && initialTarget === 'gdrive' ? 'mac' : initialTarget,
  )
  const [workspace, setWorkspace] = useState(initialWorkspace.trim() || workspaceOptions[0] || 'Personal')
  const [category, setCategory] = useState(initialCategory)
  const [permanent, setPermanent] = useState(false)
  const [documentDate, setDocumentDate] = useState(initialDocumentDate)
  const [entity, setEntity] = useState(initialEntity)
  const [docType, setDocType] = useState(initialDocType)
  const [shortRef, setShortRef] = useState(initialShortRef)
  const [customFolderPath, setCustomFolderPath] = useState('')
  const [passwordProtected, setPasswordProtected] = useState(initialPasswordProtected)
  // Transient in-memory state ONLY — never passed to onPropose, onChange, HTTP, or localStorage.
  const [localPassword, setLocalPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const desktopBridge = getDesktopBridge()
  const hasMacFolderPicker = typeof desktopBridge?.pickFilingFolder === 'function'

  // Sync controlled initialTarget changes from parent Card 2 checkboxes (respecting password-PDF local-only guard).
  useEffect(() => {
    const safeTarget: FilingTarget = passwordProtected && initialTarget === 'gdrive' ? 'mac' : initialTarget
    setTarget((prev) => (prev === safeTarget ? prev : safeTarget))
  }, [initialTarget, passwordProtected])

  // Clear transient password whenever unchecked or unmounted; switch gdrive -> mac while locked (Qodo #7).
  useEffect(() => {
    if (!passwordProtected) {
      setLocalPassword('')
    } else if (target === 'gdrive') {
      setTarget('mac')
    }
  }, [passwordProtected, target])

  useEffect(() => {
    return () => {
      setLocalPassword('')
    }
  }, [])

  const effectiveCustomFolderPath = target === 'gdrive' ? '' : customFolderPath

  const preview = useMemo(
    () =>
      buildClientFilingPreview({
        workspace,
        category,
        permanent,
        documentDate,
        entity,
        docType,
        shortRef,
        customFolderPath: effectiveCustomFolderPath,
        passwordProtected,
      }),
    [workspace, category, permanent, documentDate, entity, docType, shortRef, effectiveCustomFolderPath, passwordProtected],
  )

  const currentDraft = useMemo<FilingProposalDraft>(
    () => ({
      target,
      workspace: workspace.trim(),
      category: permanent ? 'Permanent' : category,
      permanent,
      document_date: documentDate.trim(),
      entity: entity.trim(),
      doc_type: docType.trim(),
      short_ref: shortRef.trim(),
      folder: preview.folderPath,
      file_name: passwordProtected ? null : preview.fileName,
      fy_folder: preview.fyLabel,
      password_protected: passwordProtected,
    }),
    [target, workspace, category, permanent, documentDate, entity, docType, shortRef, preview.folderPath, preview.fileName, preview.fyLabel, passwordProtected],
  )

  // Live sync filing state AND validity into parent draft (never includes localPassword).
  useEffect(() => {
    if (!onChange) return
    onChange({
      ...currentDraft,
      valid: preview.ok,
      error: preview.ok ? null : (preview.error ?? 'Invalid filing destination.'),
    })
  }, [onChange, preview.ok, preview.error, currentDraft])

  const targetSummary = target === 'both'
    ? 'Google Drive + Local Drive'
    : target === 'gdrive'
      ? 'Google Drive'
      : 'Local Drive'

  const badgeLabel = permanent
    ? 'Permanent'
    : (preview.fyLabel ?? 'Date needed')

  async function handleSelectMacFolder() {
    setSubmitError(null)
    setStatusMessage(null)
    const picker = getDesktopBridge()?.pickFilingFolder
    if (typeof picker !== 'function') return
    try {
      const result = await picker()
      if (!result || result.canceled) return
      if (typeof result.folder === 'string' && result.folder.trim()) {
        setCustomFolderPath(result.folder.trim())
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not open the Mac folder picker.')
    }
  }

  async function handlePropose() {
    if (!preview.ok || submitting) return
    setSubmitError(null)
    setStatusMessage(null)
    setSubmitting(true)
    try {
      // Never include `localPassword` in the proposal payload (Decision A2).
      if (onPropose) {
        await onPropose(currentDraft)
        setStatusMessage(
          submitStatusMessage ?? `Filing proposal queued for approval (${targetSummary}: ${preview.folderPath}).`,
        )
      } else {
        setStatusMessage(
          submitStatusMessage
            ?? `Filing target prepared for ${targetSummary}: ${passwordProtected ? `${preview.folderPath}/ (name set after unlock on Mac)` : preview.fullPath}. Approval is required before anything is written.`,
        )
      }
      setLocalPassword('')
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not create the filing proposal.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="nb-fp-card" aria-labelledby="filing-picker-heading">
      <div className="nb-fp-header">
        <h2 id="filing-picker-heading" className="nb-fp-title">
          PDF Filing Destination
        </h2>
        <span
          data-testid="filing-fy-badge"
          className={`nb-fp-badge ${permanent ? 'nb-fp-badge-permanent' : preview.ok ? '' : 'nb-fp-badge-danger'}`}
        >
          {badgeLabel}
        </span>
      </div>
      <p className="nb-fp-lead">
        Identical India FY folder tree across Google Drive (<code>drive.file</code> only) and your Mac.
        Nothing is written or uploaded until you approve the filing proposal.
      </p>

      <div className="nb-fp-segmented" role="group" aria-label="Filing destination">
        {TARGET_OPTIONS.map((opt) => {
          const disabled = passwordProtected && opt.key === 'gdrive'
          return (
            <button
              key={opt.key}
              type="button"
              className="nb-fp-segment"
              aria-pressed={target === opt.key}
              disabled={disabled}
              title={disabled ? 'Password-protected PDFs unlock locally on Mac first' : undefined}
              onClick={() => {
                setTarget(opt.key)
                setStatusMessage(null)
              }}
            >
              {opt.label}
            </button>
          )
        })}
      </div>

      <div className="nb-fp-grid">
        <div className="nb-fp-field">
          <label htmlFor="filing-workspace" className="nb-fp-label">
            Workspace
          </label>
          <select
            id="filing-workspace"
            className="nb-fp-input"
            value={workspace}
            onChange={(e) => {
              setWorkspace(e.target.value)
              setStatusMessage(null)
            }}
          >
            {workspaceOptions.map((ws) => (
              <option key={ws} value={ws}>
                {ws}
              </option>
            ))}
          </select>
        </div>

        <div className="nb-fp-field">
          <label htmlFor="filing-category" className="nb-fp-label">
            Category
          </label>
          <select
            id="filing-category"
            className="nb-fp-input"
            value={category}
            disabled={permanent}
            onChange={(e) => {
              setCategory(e.target.value)
              setStatusMessage(null)
            }}
          >
            {CA_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </div>

        <div className="nb-fp-field">
          <label htmlFor="filing-doc-date" className="nb-fp-label">
            Document date
          </label>
          <input
            id="filing-doc-date"
            type="date"
            className="nb-fp-input"
            value={documentDate}
            onChange={(e) => {
              setDocumentDate(e.target.value)
              setStatusMessage(null)
            }}
          />
        </div>

        <div className="nb-fp-field">
          <label htmlFor="filing-entity" className="nb-fp-label">
            Entity / main word
          </label>
          <input
            id="filing-entity"
            type="text"
            className="nb-fp-input"
            placeholder="e.g. Horizon"
            value={entity}
            onChange={(e) => {
              setEntity(e.target.value)
              setStatusMessage(null)
            }}
          />
        </div>

        <div className="nb-fp-field">
          <label htmlFor="filing-doc-type" className="nb-fp-label">
            Document type
          </label>
          <input
            id="filing-doc-type"
            type="text"
            className="nb-fp-input"
            placeholder="e.g. Invoice"
            value={docType}
            onChange={(e) => {
              setDocType(e.target.value)
              setStatusMessage(null)
            }}
          />
        </div>

        <div className="nb-fp-field">
          <label htmlFor="filing-short-ref" className="nb-fp-label">
            Short reference (optional)
          </label>
          <input
            id="filing-short-ref"
            type="text"
            className="nb-fp-input"
            placeholder="e.g. INV-104"
            value={shortRef}
            onChange={(e) => {
              setShortRef(e.target.value)
              setStatusMessage(null)
            }}
          />
        </div>

        <div className="nb-fp-field nb-fp-field-full">
          <label className="nb-fp-toggle-row">
            <input
              type="checkbox"
              checked={permanent}
              onChange={(e) => {
                setPermanent(e.target.checked)
                setStatusMessage(null)
              }}
            />
            <span>Permanent folder (no FY subfolder — deeds, PAN, passports, degrees)</span>
          </label>
        </div>

        {(target === 'mac' || target === 'both') ? (
          <div className="nb-fp-field nb-fp-field-full">
            <label htmlFor="filing-custom-folder" className="nb-fp-label">
              Custom folder path (optional override)
            </label>
            <div className="nb-fp-row-nowrap">
              <input
                id="filing-custom-folder"
                type="text"
                className="nb-fp-input"
                placeholder="Leave blank for automatic India FY tree"
                value={customFolderPath}
                onChange={(e) => {
                  setCustomFolderPath(e.target.value)
                  setStatusMessage(null)
                }}
              />
              <button
                type="button"
                className="nb-fp-button"
                disabled={!hasMacFolderPicker}
                onClick={() => void handleSelectMacFolder()}
              >
                Select…
              </button>
            </div>
            {!hasMacFolderPicker ? (
              <span className="nb-fp-meta">
                Native Mac folder picker is available inside the NamBox Mac app.
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="nb-fp-field nb-fp-field-full">
          <label className="nb-fp-toggle-row">
            <input
              type="checkbox"
              checked={passwordProtected}
              onChange={(e) => {
                setPasswordProtected(e.target.checked)
                setStatusMessage(null)
              }}
            />
            <span>Password-protected PDF (unlocks locally on Mac only)</span>
          </label>
        </div>
      </div>

      {passwordProtected ? (
        <div className="nb-fp-password-panel">
          <div className="nb-fp-row-nowrap">
            <input
              type="password"
              aria-label="Local PDF password"
              autoComplete="off"
              className="nb-fp-input"
              placeholder="Enter PDF password (local Mac only)"
              value={localPassword}
              onChange={(e) => setLocalPassword(e.target.value)}
            />
            <button
              type="button"
              className="nb-fp-button"
              disabled={!onOpenPdf}
              title={!onOpenPdf ? 'Available in the Mac app' : undefined}
              onClick={() => onOpenPdf?.()}
            >
              Open PDF
            </button>
          </div>
          <span className="nb-fp-meta">
            Password stays in memory on your Mac to unlock locally and is never sent to or saved on the server.
            {!onOpenPdf ? ' Open PDF is available in the Mac app.' : ''}
          </span>
        </div>
      ) : null}

      <div className="nb-fp-preview-box" aria-live="polite">
        <div className="nb-fp-preview-label">
          Target path preview ({targetSummary}
          {(target === 'gdrive' || target === 'both') && driveConnected !== undefined
            ? ` · Drive ${driveConnected ? 'connected' : 'not connected yet'}`
            : ''}
          )
        </div>
        <div className="nb-fp-preview-path" data-testid="filing-path-preview">
          {preview.ok
            ? (passwordProtected
              ? `${preview.folderPath}/ (filename set after unlock on Mac)`
              : preview.fullPath)
            : 'Invalid filing destination'}
        </div>
      </div>

      {!preview.ok && preview.error ? (
        (!documentDate.trim() && preview.error.includes('document date')) ? (
          <p className="nb-fp-meta" style={{ margin: '10px 0 0' }}>
            Select a document date to preview its India financial year folder.
          </p>
        ) : (
          <p role="alert" className="nb-fp-alert" data-testid="filing-path-error">
            {preview.error}
          </p>
        )
      ) : null}

      {submitError ? (
        <p role="alert" className="nb-fp-alert">
          {submitError}
        </p>
      ) : null}

      {statusMessage ? (
        <p role="status" className="nb-fp-status">
          {statusMessage}
        </p>
      ) : null}

      <div className="nb-fp-footer">
        <span className="nb-fp-meta">
          Approval required before any file is uploaded or saved. Downloads and Desktop are always blocked.
        </span>
        <button
          type="button"
          className="nb-fp-button nb-fp-primary-button"
          disabled={!preview.ok || submitting}
          onClick={() => void handlePropose()}
        >
          {submitting ? 'Applying…' : submitLabel}
        </button>
      </div>
    </section>
  )
}
