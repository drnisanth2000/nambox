// GB3 (V2-32): Gmail parity tab bar (Primary | Promotions | Bin | Spam) and mirrored label filter pills.
// Bin and Spam stay strictly read-only until owner-approved "Restore to Inbox" or "Not Spam".
import { useRef, type KeyboardEvent } from 'react'
import { GMAIL_TABS, isReadOnlyMailTab, type GmailTabKey } from '../api/mailV2'
import { Icon } from './icons'
import css from './MailTabsBar.module.css'

export interface MailTabsBarProps {
  activeTab: GmailTabKey
  activeLabel: string | null
  labels: readonly string[]
  onSelectTab: (tab: GmailTabKey) => void
  onSelectLabel: (label: string | null) => void
}

export function MailTabsBar({
  activeTab,
  activeLabel,
  labels,
  onSelectTab,
  onSelectLabel,
}: MailTabsBarProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const readOnly = isReadOnlyMailTab(activeTab)
  const restoreLabel = activeTab === 'bin' ? 'Restore to Inbox' : 'Not Spam'

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % GMAIL_TABS.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + GMAIL_TABS.length) % GMAIL_TABS.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = GMAIL_TABS.length - 1
    if (nextIdx === null) return
    e.preventDefault()
    const target = GMAIL_TABS[nextIdx]
    if (!target) return
    onSelectTab(target.key)
    tabRefs.current[nextIdx]?.focus()
  }

  return (
    <div className={css.wrapper}>
      <div className={css.row}>
        <div role="tablist" aria-label="Mail tabs" className={css.tablist}>
          {GMAIL_TABS.map((tab, idx) => {
            const active = tab.key === activeTab
            return (
              <button
                key={tab.key}
                ref={(el) => { tabRefs.current[idx] = el }}
                type="button"
                role="tab"
                id={`nambox-mail-tab-${tab.key}`}
                aria-selected={active}
                aria-controls="nambox-inbox-tabpanel"
                tabIndex={active ? 0 : -1}
                className={`${css.tab} ${active ? css.tabActive : ''}`}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                onClick={() => onSelectTab(tab.key)}
              >
                <span>{tab.label}</span>
                {tab.readOnly ? (
                  <span className={css.lockBadge}>Read-only</span>
                ) : null}
              </button>
            )
          })}
        </div>

        {labels.length > 0 ? (
          <div className={css.labels} role="group" aria-label="Gmail labels">
            <span className={css.labelsTitle}>Labels</span>
            <button
              type="button"
              aria-pressed={activeLabel === null}
              className={`${css.pill} ${activeLabel === null ? css.pillActive : ''}`}
              onClick={() => onSelectLabel(null)}
            >
              All
            </button>
            {labels.map((label) => {
              const selected = activeLabel?.toLowerCase() === label.toLowerCase()
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={selected}
                  className={`${css.pill} ${selected ? css.pillActive : ''}`}
                  onClick={() => onSelectLabel(selected ? null : label)}
                >
                  <Icon name="tag" size={12} />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      {readOnly ? (
        <div role="status" className={css.readOnlyBanner} data-testid="mail-readonly-banner">
          <Icon name="shield" size={15} />
          <span>
            <strong>{activeTab === 'bin' ? 'Bin' : 'Spam'} is read-only.</strong>{' '}
            Messages stay untouched until you approve <strong>{restoreLabel}</strong>.
          </span>
        </div>
      ) : null}
    </div>
  )
}
