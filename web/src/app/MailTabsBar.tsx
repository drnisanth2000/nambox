// GB3 (V2-32): Gmail parity tab bar (Primary | Promotions | Bin | Spam) and mirrored label filter pills.
// Bin and Spam stay strictly read-only until owner-approved "Restore to Inbox" or "Not Spam".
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
  const readOnly = isReadOnlyMailTab(activeTab)
  const restoreLabel = activeTab === 'bin' ? 'Restore to Inbox' : 'Not Spam'

  return (
    <div className={css.wrapper}>
      <div className={css.row}>
        <div role="tablist" aria-label="Mail tabs" className={css.tablist}>
          {GMAIL_TABS.map((tab) => {
            const active = tab.key === activeTab
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${css.tab} ${active ? css.tabActive : ''}`}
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
