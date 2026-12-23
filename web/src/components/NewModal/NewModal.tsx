// GB8 (V2-20, V2-33): Shared `+ New` modal shell with `Email` and `Capture / Note` tabs.
// `Capture / Note` tab body is filled by GB10 (`CaptureTab*`); GB8 ships the shared shell + `EmailTab`.
import { useState, type ReactNode } from 'react'
import { EmailTab, type EmailTabProps } from './EmailTab'
import './NewModal.css'

export type NewModalTab = 'email' | 'capture'

export interface NewModalProps {
  open: boolean
  initialTab?: NewModalTab
  onClose?: () => void
  emailProps?: EmailTabProps
  captureSlot?: ReactNode
}

export function NewModal({
  open,
  initialTab = 'email',
  onClose,
  emailProps,
  captureSlot,
}: NewModalProps) {
  const [activeTab, setActiveTab] = useState<NewModalTab>(initialTab)

  if (!open) return null

  return (
    <div className="nb-new-modal-backdrop" role="presentation">
      <div
        className="nb-new-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New item"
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
          {activeTab === 'email' ? (
            <EmailTab {...emailProps} />
          ) : (
            captureSlot ?? (
              <div className="nb-alert-ok" data-testid="capture-tab-placeholder">
                Quick Capture / Note arrives in the next Wave 1 block (GB10).
              </div>
            )
          )}
        </div>
      </div>
    </div>
  )
}
