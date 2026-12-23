// GB3 (V2-07): refactored collapsible navigation shell.
// Primary nav: Today, Inbox, MyBox, Outbox.
// Workspace group: Clinic, Home & Bills, Education, Personal (merged with registry tags).
// Bottom utility Settings groups Devices, Rules, Study, Audit while keeping all legacy routes alive.
import { useState } from 'react'
import type { WorkspaceOption } from '../api/mailV2'
import { Icon, type IconName } from './icons'
import { Link, matchWorkspaceRoute, useLocationSearch, useRoute, workspacePath } from './router'
import { useApiData } from './useApiData'
import type { UiPreferences } from './preferences'
import css from './Sidebar.module.css'

const NEXT_THEME: Record<UiPreferences['theme'], UiPreferences['theme']> = {
  light: 'dark',
  dark: 'system',
  system: 'light',
}
const THEME_ICON: Record<UiPreferences['theme'], IconName> = { light: 'sun', dark: 'moon', system: 'half' }

export const PRIMARY_NAV: ReadonlyArray<{ to: string; icon: IconName; label: string }> = [
  { to: '/inbox', icon: 'inbox', label: 'Inbox' },
  { to: '/outbox', icon: 'out', label: 'Outbox' },
  { to: '/mybox', icon: 'box', label: 'MyBox' },
]

export const SETTINGS_SUBLINKS: ReadonlyArray<{ to: string; icon: IconName; label: string }> = [
  { to: '/devices', icon: 'device', label: 'Devices' },
  { to: '/study', icon: 'shield', label: 'Study' },
  { to: '/audit', icon: 'audit', label: 'Audit' },
]

function LiveItem({
  to,
  icon,
  label,
  active,
  onNavigate,
}: {
  to: string
  icon: IconName
  label: string
  active: boolean
  onNavigate?: () => void
}) {
  return (
    <Link
      to={to}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={`${css.item} ${active ? css.active : ''}`}
      {...(onNavigate ? { onClick: onNavigate } : {})}
    >
      <Icon name={icon} />
      <span className={css.label}>{label}</span>
    </Link>
  )
}

export interface SidebarProps {
  collapsed: boolean
  preferences: UiPreferences
  workspaces: readonly WorkspaceOption[]
  onToggleCollapsed: () => void
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
  onOpenSearch: () => void
  onOpenNew: () => void
  onCloseMobile?: () => void
}

export function Sidebar({
  collapsed,
  preferences,
  workspaces,
  onToggleCollapsed,
  onPreferences,
  onOpenSearch,
  onOpenNew,
  onCloseMobile,
}: SidebarProps) {
  const route = useRoute()
  const search = useLocationSearch()
  const activeWorkspace = matchWorkspaceRoute(route, search)
  const [workspacesOpen, setWorkspacesOpen] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(true)

  const account = useApiData((api) => api.getAccount(), [], { cacheKey: 'shell:account' })
  const kill = useApiData((api) => api.getKillSwitch(), [route], { cacheKey: 'shell:kill-switch' })

  const killLabel =
    kill.status === 'error' ? 'Kill switch (state unknown)' : kill.data?.on ? 'Kill switch (on)' : 'Kill switch'

  const settingsActive = route === '/settings' || SETTINGS_SUBLINKS.some((s) => s.to === route)

  return (
    <>
      {!collapsed && onCloseMobile ? (
        <button
          type="button"
          className={css.mobileBackdrop}
          aria-label="Close navigation menu"
          onClick={onCloseMobile}
        />
      ) : null}

      <aside className={`${css.sidebar} ${collapsed ? css.collapsed : ''}`} aria-label="Primary sidebar">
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

        <button
          type="button"
          aria-label="New item"
          className={css.newBtn}
          onClick={onOpenNew}
        >
          <Icon name="plus" size={15} strokeWidth={2.2} />
          <span className={css.label}>New</span>
        </button>

        <button
          type="button"
          aria-label="Search"
          className={css.searchBtn}
          onClick={onOpenSearch}
        >
          <Icon name="search" size={14} />
          <span className={css.label}>Search</span>
          <span className={css.hint} aria-hidden="true">⌘K</span>
        </button>

        <nav aria-label="Places" className={css.places}>
          {PRIMARY_NAV.map((item) => (
            <LiveItem
              key={item.to}
              to={item.to}
              icon={item.icon}
              label={item.label}
              active={route === item.to}
              {...(onCloseMobile ? { onNavigate: onCloseMobile } : {})}
            />
          ))}
        </nav>

        <div className={css.groupSection} role="group" aria-label="Workspaces">
          <button
            type="button"
            className={css.groupToggle}
            aria-expanded={workspacesOpen}
            onClick={() => setWorkspacesOpen((v) => !v)}
          >
            <span>Workspaces</span>
            <Icon name="chev" size={13} />
          </button>
          {workspacesOpen ? (
            <nav aria-label="Workspace links" className={css.places}>
              {workspaces.map((ws) => {
                const to = workspacePath(ws.key)
                const active = activeWorkspace?.toLowerCase() === ws.key.toLowerCase()
                return (
                  <Link
                    key={ws.key}
                    to={to}
                    aria-label={ws.label}
                    aria-current={active ? 'page' : undefined}
                    className={`${css.item} ${active ? css.active : ''}`}
                    {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
                  >
                    <span className={css.wsDot} aria-hidden="true" />
                    <span className={css.label}>{ws.label}</span>
                  </Link>
                )
              })}
            </nav>
          ) : null}
        </div>

        <div className={css.settingsUtility}>
          {collapsed ? (
            <LiveItem
              to="/settings"
              icon="gear"
              label="Settings utility"
              active={settingsActive}
              {...(onCloseMobile ? { onNavigate: onCloseMobile } : {})}
            />
          ) : (
            <>
              <button
                type="button"
                className={css.groupToggle}
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((v) => !v)}
              >
                <span>Settings</span>
                <Icon name="chev" size={13} />
              </button>
              {settingsOpen ? (
                <nav aria-label="Settings links" className={css.subNav}>
                  {SETTINGS_SUBLINKS.map((item) => (
                    <Link
                      key={item.to}
                      to={item.to}
                      aria-label={item.label}
                      aria-current={route === item.to ? 'page' : undefined}
                      className={`${css.subItem} ${route === item.to ? css.active : ''}`}
                      {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
                    >
                      <Icon name={item.icon} size={14} />
                      <span>{item.label}</span>
                    </Link>
                  ))}
                </nav>
              ) : null}
            </>
          )}
        </div>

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
          <Link
            to="/settings"
            aria-label="Settings"
            className={`${css.square} ${route === '/settings' ? css.active : ''}`}
            {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
          >
            <Icon name="gear" strokeWidth={1.8} />
          </Link>
          <Link
            to="/settings"
            aria-label={killLabel}
            className={`${css.square} ${css.power}`}
            {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
          >
            <Icon name="power" />
            {kill.status === 'error' ? <span className={`${css.killDot} ${css.killUnknown}`} data-testid="kill-switch-unknown" /> : null}
            {kill.data?.on ? <span className={css.killDot} data-testid="kill-switch-on" /> : null}
          </Link>
        </div>
      </aside>
    </>
  )
}

/** Compact 4-item bottom tab bar rendered on Phone viewports (<768px) per V2-33. */
const MOBILE_NAV: ReadonlyArray<{ to: string; icon: IconName; label: string }> = [
  ...PRIMARY_NAV,
  { to: '/settings', icon: 'gear', label: 'Settings' },
]

export function MobileBottomNav() {
  const route = useRoute()
  return (
    <nav aria-label="Mobile navigation" className={css.bottomBar}>
      {MOBILE_NAV.map((item) => {
        const active = route === item.to
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? 'page' : undefined}
            className={`${css.bottomTab} ${active ? css.bottomTabActive : ''}`}
          >
            <Icon name={item.icon} size={18} />
            <span>{item.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}
