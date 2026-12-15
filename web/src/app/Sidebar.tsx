import type { ReactNode } from 'react'
import { Icon, type IconName } from './icons'
import { Link, useRoute } from './router'
import { useApiData } from './useApiData'
import type { UiPreferences } from './preferences'
import css from './Sidebar.module.css'

const APPS = [
  { letter: 'H', colour: '#2C4B75', name: 'Hospital mail' },
  { letter: 'W', colour: '#1F7A55', name: 'WhatsApp' },
  { letter: 'T', colour: '#2A7FB8', name: 'Telegram' },
  { letter: 'N', colour: '#3D4A5C', name: 'Notion' },
  { letter: 'S', colour: '#6B4C9A', name: 'Slack' },
]

const NEXT_THEME: Record<UiPreferences['theme'], UiPreferences['theme']> = {
  light: 'dark',
  dark: 'system',
  system: 'light',
}
const THEME_ICON: Record<UiPreferences['theme'], IconName> = { light: 'sun', dark: 'moon', system: 'half' }

/** Shown, not yet live. Clicking does nothing. */
function Disabled({ icon, label, hint }: { icon: IconName; label: string; hint?: string }) {
  return (
    <button type="button" aria-disabled="true" title="Not in this phase" aria-label={label} className={css.item}>
      <Icon name={icon} />
      <span className={css.label}>{label}</span>
      {hint ? (
        <span className={css.hint} aria-hidden="true">
          {hint}
        </span>
      ) : null}
    </button>
  )
}

function LiveItem({ to, icon, label, active }: { to: string; icon: IconName; label: string; active: boolean }) {
  return (
    <Link to={to} aria-label={label} aria-current={active ? 'page' : undefined} className={`${css.item} ${active ? css.active : ''}`}>
      <Icon name={icon} />
      <span className={css.label}>{label}</span>
    </Link>
  )
}

function Heading({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return (
    <div className={css.heading}>
      <span className={css.headingText}>{children}</span>
      {extra}
    </div>
  )
}

export function Sidebar({
  collapsed,
  preferences,
  onPreferences,
  onToggleCollapsed,
}: {
  collapsed: boolean
  preferences: UiPreferences
  onToggleCollapsed: () => void
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
}) {
  const route = useRoute()
  const account = useApiData((api) => api.getAccount(), [])
  const kill = useApiData((api) => api.getKillSwitch(), [route])

  const killLabel =
    kill.status === 'error' ? 'Kill switch (state unknown)' : kill.data?.on ? 'Kill switch (on)' : 'Kill switch'

  return (
    <aside className={`${css.sidebar} ${collapsed ? css.collapsed : ''}`}>
      <div className={css.header}>
        <div className={css.logo}>
          <Icon name="home" size={17} strokeWidth={2} />
        </div>
        {collapsed ? null : (
          <div className={css.brand}>
            NamBox
            <br />
            <span className={css.brandSub}>Clinic workspace</span>
          </div>
        )}
        <button
          type="button"
          aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
          className={css.square}
          onClick={onToggleCollapsed}
        >
          <Icon name="collapse" strokeWidth={1.8} />
        </button>
      </div>

      <div className={css.sectionLabel}>WORKSPACE</div>
      <button type="button" aria-disabled="true" title="Not in this phase" aria-label="Clinic" className={css.picker}>
        <span className={css.wsIcon}>
          <Icon name="bldg" />
        </span>
        <span className={css.label}>Clinic</span>
        <Icon name="updown" size={14} strokeWidth={2} />
      </button>

      <nav aria-label="Places" className={css.places}>
        <LiveItem to="/inbox" icon="inbox" label="Inbox" active={route === '/inbox'} />
        <LiveItem to="/today" icon="sun" label="Today" active={route === '/today'} />
        <LiveItem to="/outbox" icon="out" label="Outbox" active={route === '/outbox'} />
        <Disabled icon="map" label="Life map" />
        <Disabled icon="search" label="Search" hint="⌘K" />
      </nav>

      {/* First-release screens (A7): placeholders until their E tickets build them. Inbox (E2) stays in Places. */}
      <Heading>FIRST RELEASE</Heading>
      <nav aria-label="First release" className={css.places}>
        <LiveItem to="/approvals" icon="action" label="Approvals" active={route === '/approvals'} />
        <LiveItem to="/cleanup" icon="trash" label="Clean-up" active={route === '/cleanup'} />
        <LiveItem to="/rules" icon="knowledge" label="Rules" active={route === '/rules'} />
        <LiveItem to="/setup" icon="gear" label="First-run setup" active={route === '/setup'} />
      </nav>

      <Heading extra={<span className={css.plus}>+</span>}>APPS</Heading>
      <div className={css.tiles}>
        {APPS.map((a) => (
          <button
            key={a.name}
            type="button"
            aria-disabled="true"
            title="Not in this phase"
            aria-label={a.name}
            className={css.tile}
            style={{ background: a.colour }}
          >
            {a.letter}
          </button>
        ))}
      </div>

      <Heading>FAVOURITES</Heading>
      <Disabled icon="star" label="Invoices · unpaid" />
      <Disabled icon="star" label="Matters · open" />

      <Heading>BOXES</Heading>
      <Disabled icon="action" label="Action" />
      <Disabled icon="knowledge" label="Knowledge" />
      <Disabled icon="people" label="People" />
      <Disabled icon="memory" label="Memory" />

      <button type="button" aria-disabled="true" title="Not in this phase" aria-label="Agents" className={css.heading}>
        <span className={css.headingText}>▸ AGENTS</span>
      </button>
      <Disabled icon="more" label="More" hint="Private, Archive…" />

      <div className={css.footer}>
        <span className={css.avatar}>{account.data?.initials ?? ''}</span>
        <span className={css.name}>{account.data?.display_name ?? ''}</span>
        <button
          type="button"
          aria-label="Theme"
          title={`Theme: ${preferences.theme}`}
          className={css.square}
          onClick={() => onPreferences((p) => ({ ...p, theme: NEXT_THEME[p.theme] }))}
        >
          <Icon name={THEME_ICON[preferences.theme]} />
        </button>
        <Link to="/settings" aria-label="Settings" className={`${css.square} ${route === '/settings' ? css.active : ''}`}>
          <Icon name="gear" strokeWidth={1.8} />
        </Link>
        <Link to="/settings" aria-label={killLabel} className={`${css.square} ${css.power}`}>
          <Icon name="power" />
          {kill.status === 'error' ? <span className={`${css.killDot} ${css.killUnknown}`} data-testid="kill-switch-unknown" /> : null}
          {kill.data?.on ? <span className={css.killDot} data-testid="kill-switch-on" /> : null}
        </Link>
      </div>
    </aside>
  )
}
