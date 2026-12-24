// GB8 (V2-20, V2-33): Shared `+ New` modal shell with `Email` and `Capture / Note` tabs.
// `Capture / Note` tab body is filled by GB10 (`CaptureTab*`); GB8 ships the shared shell + `EmailTab`.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { CaptureTab, type CaptureTabProps } from './CaptureTab'
import { EmailTab, type EmailTabProps } from './EmailTab'
import './NewModal.css'

export type NewModalTab = 'email' | 'capture'

export interface NewModalProps {
  open: boolean
  initialTab?: NewModalTab
  onClose?: () => void
  emailProps?: EmailTabProps
  captureProps?: CaptureTabProps
  captureSlot?: ReactNode
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function NewModal({
  open,
  initialTab = 'email',
  onClose,
  emailProps,
  captureProps,
  captureSlot,
}: NewModalProps) {
  const [activeTab, setActiveTab] = useState<NewModalTab>(initialTab)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    if (dialog) {
      const firstFocusable = dialog.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
      ;(firstFocusable ?? dialog).focus()
    }
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown)
      previousFocusRef.current?.focus?.()
    }
  }, [open, onClose])

  if (!open) return null

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose?.()
      return
    }
    if (e.key !== 'Tab') return
    const dialog = dialogRef.current
    if (!dialog) return
    const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
      .filter((el) => el.offsetParent !== null && !el.closest('[hidden]'))
    if (focusables.length === 0) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="nb-new-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div
        ref={dialogRef}
        className="nb-new-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New item"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid="new-modal"
      >
        <div className="nb-new-modal__header">
          <div className="nb-new-modal__tabs" role="tablist" aria-label="Create new">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'email'}
              className="nb-new-modal__tab"
              onClick={() => setActiveTab('email')}
              data-testid="new-modal-tab-email"
            >
              Email
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'capture'}
              className="nb-new-modal__tab"
              onClick={() => setActiveTab('capture')}
              data-testid="new-modal-tab-capture"
            >
              Capture / Note
            </button>
          </div>

          {onClose && (
            <button
              type="button"
              className="nb-new-modal__close"
              onClick={onClose}
              aria-label="Close"
            >
              ✕
            </button>
          )}
        </div>

        <div className="nb-new-modal__body">
          {/* Keep both tabs mounted while hidden so switching tabs preserves unsent drafts. */}
          <div role="tabpanel" hidden={activeTab !== 'email'}>
            <EmailTab
              {...emailProps}
              onNavigateSettings={emailProps?.onNavigateSettings ?? onClose}
            />
          </div>
          <div role="tabpanel" hidden={activeTab !== 'capture'}>
            {captureSlot ?? (
              <CaptureTab
                {...captureProps}
                onNavigateSettings={captureProps?.onNavigateSettings ?? onClose}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
