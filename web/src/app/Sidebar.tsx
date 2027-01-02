// GB3 (V2-07) & Round-2 UI Cleanup: Clean 224px collapsible navigation shell matching the
// frozen LifeMap palette mockups (nambox_proposal_tab_ui).
// Primary nav: Inbox, Outbox, MyBox with live count badges.
// Compact filter dropdowns: WORKSPACES, FILTER BY LABEL, FILTER BY TAGS.
// Compact bottom utility row (Devices, Study, Audit) + Owner footer with theme, settings, kill switch.
import type { WorkspaceOption } from '../api/mailV2'
import { Icon, type IconName } from './icons'
import { Link, matchWorkspaceRoute, navigate, useLocationSearch, useRoute, workspacePath } from './router'
import { useApiData } from './useApiData'
import type { UiPreferences } from './preferences'
import css from './Sidebar.module.css'

const NEXT_THEME: Record<UiPreferences['theme'], UiPreferences['theme']> = {
  light: 'dark',
  dark: 'system',
  system: 'light',
}
const THEME_ICON: Record<UiPreferences['theme'], IconName> = { light: 'sun', dark: 'moon', system: 'half' }

export const PRIMARY_NAV: ReadonlyArray<{ to: string; icon: IconName; label: string; countKey: 'inbox' | 'outbox' | 'mybox' | 'snoozed' | 'calendar' | 'finance' | 'creator' }> = [
  { to: '/inbox', icon: 'inbox', label: 'Inbox', countKey: 'inbox' },
  { to: '/outbox', icon: 'out', label: 'Outbox', countKey: 'outbox' },
  { to: '/mybox', icon: 'box', label: 'MyBox', countKey: 'mybox' },
  { to: '/snoozed', icon: 'clock', label: 'Snoozed', countKey: 'snoozed' },
  { to: '/calendar', icon: 'calendar', label: 'Calendar', countKey: 'calendar' },
  { to: '/finance', icon: 'finance', label: 'Finance', countKey: 'finance' },
  { to: '/creator', icon: 'sparkle', label: 'Creator Studio', countKey: 'creator' },
]

export interface TaxonomyOption {
  key: string
  label: string
}

export const SETTINGS_SUBLINKS: ReadonlyArray<{ to: string; icon: IconName; label: string }> = [
  { to: '/vault', icon: 'lock', label: 'Vault' },
  { to: '/devices', icon: 'device', label: 'Devices' },
  { to: '/study', icon: 'shield', label: 'Study' },
  { to: '/audit', icon: 'audit', label: 'Audit' },
]

export interface SidebarCounts {
  inbox?: number
  outbox?: number
  mybox?: number
  snoozed?: number
  calendar?: number
  finance?: number
  creator?: number
}

const HONORIFICS = new Set(['dr', 'dr.', 'mr', 'mr.', 'mrs', 'mrs.', 'ms', 'ms.', 'prof', 'prof.'])

export function resolveAccountDisplay(
  account: { display_name?: string; initials?: string } | undefined,
): { displayName: string; initials: string } {
  if (!account) return { displayName: '', initials: '' }
  const rawName = (account.display_name ?? '').trim()
  const isPlaceholder =
    rawName.length === 0
    || /^\[.*\]$/.test(rawName)
    || /^your\s+name$/i.test(rawName)
  if (isPlaceholder) {
    return { displayName: 'Owner', initials: 'NB' }
  }
  const words = rawName.split(/\s+/).filter(Boolean)
  const meaningful = words.length > 1 && HONORIFICS.has(words[0]!.toLowerCase()) ? words.slice(1) : words
  let derivedInitials = 'NB'
  if (meaningful.length >= 2) {
    derivedInitials = `${meaningful[0]![0] ?? ''}${meaningful[meaningful.length - 1]![0] ?? ''}`.toUpperCase()
  } else if (meaningful.length === 1) {
    derivedInitials = meaningful[0]!.slice(0, 2).toUpperCase()
  }
  const rawInitials = (account.initials ?? '').trim().toUpperCase()
  const initials =
    rawInitials.length >= 1 && rawInitials.length <= 2 && rawInitials !== 'YN'
      ? rawInitials
      : derivedInitials
  return { displayName: rawName, initials }
}

function LiveItem({
  to,
  icon,
  label,
  active,
  badge,
  testId,
  badgeTestId,
  onNavigate,
}: {
  to: string
  icon: IconName
  label: string
  active: boolean
  badge?: number
  testId?: string
  badgeTestId?: string
  onNavigate?: () => void
}) {
  return (
    <Link
      to={to}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      data-testid={testId}
      className={`${css.item} ${active ? css.active : ''}`}
      {...(onNavigate ? { onClick: onNavigate } : {})}
    >
      <Icon name={icon} size={16} strokeWidth={1.85} />
      <span className={css.label}>{label}</span>
      {typeof badge === 'number' && badge > 0 ? (
        <span className={css.badge} data-testid={badgeTestId} aria-hidden="true">
          {badge}
        </span>
      ) : null}
    </Link>
  )
}

export interface SidebarProps {
  collapsed: boolean
  width?: number
  preferences: UiPreferences
  workspaces: readonly WorkspaceOption[]
  labels?: readonly string[]
  nbLabels?: readonly TaxonomyOption[]
  tags?: readonly TaxonomyOption[]
  counts?: SidebarCounts
  onToggleCollapsed: () => void
  onStartResize?: (e: React.MouseEvent<HTMLDivElement> | React.PointerEvent<HTMLDivElement>) => void
  onAdjustWidth?: (delta: number) => void
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
  onOpenNew: () => void
  onCloseMobile?: () => void
}

export function matchTagRoute(route: string): string | null {
  if (!route.startsWith('/tags/')) return null
  const raw = route.slice('/tags/'.length)
  if (!raw) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function Sidebar({
  collapsed,
  width,
  preferences,
  workspaces,
  labels = [],
  nbLabels = [],
  tags = [],
  counts,
  onToggleCollapsed,
  onStartResize,
  onAdjustWidth,
  onPreferences,
  onOpenNew,
  onCloseMobile,
}: SidebarProps) {
  const route = useRoute()
  const search = useLocationSearch()
  const activeWorkspace = matchWorkspaceRoute(route, search)
  const searchParams = new URLSearchParams(search)
  const activeTag = matchTagRoute(route)
  const activeEmailLabel = route === '/inbox' ? (searchParams.get('email_label') || searchParams.get('label') || null) : null
  const activeNbLabel = route === '/inbox' ? (searchParams.get('nb_label') || null) : null

  const account = useApiData((api) => api.getAccount(), [], { cacheKey: 'shell:account' })
  const kill = useApiData((api) => api.getKillSwitch(), [route], { cacheKey: 'shell:kill-switch' })

  const killLabel =
    kill.status === 'error' ? 'Kill switch (state unknown)' : kill.data?.on ? 'Kill switch (on)' : 'Kill switch'

  const settingsActive = route === '/settings' || SETTINGS_SUBLINKS.some((s) => s.to === route)
  const activeWsOption = activeWorkspace
    ? workspaces.find((w) => w.key.toLowerCase() === activeWorkspace.toLowerCase() || w.label.toLowerCase() === activeWorkspace.toLowerCase())
    : null
  const selectedWorkspaceValue = activeWsOption?.key ?? (activeWorkspace ?? '')
  const brandSubtitle = activeWorkspace
    ? `${activeWsOption?.label ?? activeWorkspace} workspace`
    : 'One inbox, one outbox'
  const accountDisplay = resolveAccountDisplay(account.data)

  const matchedNbLabel = activeNbLabel
    ? nbLabels.find((l) => l.label.toLowerCase() === activeNbLabel.toLowerCase() || l.key.toLowerCase() === activeNbLabel.toLowerCase())
    : null
  const selectedNbLabelValue = matchedNbLabel?.label ?? (activeNbLabel ?? '')

  const matchedTagOption = activeTag
    ? tags.find((t) => t.label.toLowerCase() === activeTag.toLowerCase() || t.key.toLowerCase() === activeTag.toLowerCase())
    : null
  const selectedTagValue = matchedTagOption?.label ?? (activeTag ?? '')

  function handleWorkspaceChange(nextKey: string) {
    if (!nextKey) {
      navigate('/inbox')
    } else {
      navigate(workspacePath(nextKey))
    }
    onCloseMobile?.()
  }

  function handleEmailLabelChange(nextLabel: string) {
    if (!nextLabel) {
      navigate('/inbox')
    } else {
      navigate(`/inbox?email_label=${encodeURIComponent(nextLabel)}`)
    }
    onCloseMobile?.()
  }

  function handleNbLabelChange(nextNbLabel: string) {
    if (!nextNbLabel) {
      navigate('/inbox')
    } else {
      navigate(`/inbox?nb_label=${encodeURIComponent(nextNbLabel)}`)
    }
    onCloseMobile?.()
  }

  function handleTagChange(nextTag: string) {
    if (!nextTag) {
      navigate('/inbox')
    } else {
      navigate(`/tags/${encodeURIComponent(nextTag)}`)
    }
    onCloseMobile?.()
  }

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

      <aside
        className={`${css.sidebar} ${collapsed ? css.collapsed : ''}`}
        style={!collapsed && typeof width === 'number' ? { width: `${width}px`, flex: `0 0 ${width}px` } : undefined}
        aria-label="Primary sidebar"
      >
        <div className={css.header}>
          <div className={css.logo}>
            <Icon name="box" size={18} strokeWidth={2} />
          </div>
          {collapsed ? null : (
            <div className={css.brand}>
              <span className={css.brandTitle}>NamBox</span>
              <span className={css.brandSub} data-testid="sidebar-subtitle">{brandSubtitle}</span>
            </div>
          )}
          <button
            type="button"
            aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
            className={css.square}
            onClick={onToggleCollapsed}
          >
            <Icon name={collapsed ? 'chevronRight' : 'chevronLeft'} size={15} strokeWidth={2} />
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

        <nav aria-label="Places" className={css.places}>
          {PRIMARY_NAV.filter((item) => {
            if (item.countKey === 'finance' && preferences.accountingPackEnabled === false) return false
            if (item.countKey === 'creator' && preferences.creatorPackEnabled !== true) return false
            return true
          }).map((item) => {
            const badgeValue = counts?.[item.countKey]
            return (
              <LiveItem
                key={item.to}
                to={item.to}
                icon={item.icon}
                label={item.label}
                active={route === item.to}
                testId={`nav-${item.countKey}`}
                badgeTestId={`nav-badge-${item.countKey}`}
                {...(typeof badgeValue === 'number' ? { badge: badgeValue } : {})}
                {...(onCloseMobile ? { onNavigate: onCloseMobile } : {})}
              />
            )
          })}
        </nav>

        {!collapsed ? (
          <div className={css.filtersStack} aria-label="Filters">
            <div className={css.filterGroup}>
              <label htmlFor="sidebar-workspace-select" className={css.filterLabel}>
                Workspaces
              </label>
              <select
                id="sidebar-workspace-select"
                aria-label="Workspaces"
                data-testid="sidebar-workspace-select"
                className={css.filterSelect}
                value={selectedWorkspaceValue}
                onChange={(e) => handleWorkspaceChange(e.target.value)}
              >
                <option value="">All</option>
                {workspaces.map((ws) => (
                  <option key={ws.key} value={ws.key}>
                    {ws.label}
                  </option>
                ))}
                {activeWorkspace && !activeWsOption ? (
                  <option value={activeWorkspace}>{activeWorkspace}</option>
                ) : null}
              </select>
            </div>

            <div className={css.filterGroup}>
              <label htmlFor="sidebar-email-label-select" className={css.filterLabel}>
                Label (Email)
              </label>
              <select
                id="sidebar-email-label-select"
                aria-label="Label (Email)"
                data-testid="sidebar-email-label-select"
                className={css.filterSelect}
                value={activeEmailLabel ?? ''}
                onChange={(e) => handleEmailLabelChange(e.target.value)}
              >
                <option value="">Any</option>
                {activeEmailLabel && !labels.includes(activeEmailLabel) ? (
                  <option value={activeEmailLabel}>{activeEmailLabel}</option>
                ) : null}
                {labels.map((lbl) => (
                  <option key={lbl} value={lbl}>
                    {lbl}
                  </option>
                ))}
              </select>
            </div>

            <div className={css.filterGroup}>
              <label htmlFor="sidebar-nb-label-select" className={css.filterLabel}>
                Label (NB)
              </label>
              <select
                id="sidebar-nb-label-select"
                aria-label="Label (NB)"
                data-testid="sidebar-nb-label-select"
                className={css.filterSelect}
                value={selectedNbLabelValue}
                onChange={(e) => handleNbLabelChange(e.target.value)}
              >
                <option value="">Any</option>
                {activeNbLabel && !matchedNbLabel ? (
                  <option value={activeNbLabel}>{activeNbLabel}</option>
                ) : null}
                {nbLabels.map((lbl) => (
                  <option key={lbl.key} value={lbl.label}>
                    {lbl.label}
                  </option>
                ))}
              </select>
            </div>

            <div className={css.filterGroup}>
              <label htmlFor="sidebar-tag-select" className={css.filterLabel}>
                Tags
              </label>
              <select
                id="sidebar-tag-select"
                aria-label="Tags"
                data-testid="sidebar-tag-select"
                className={css.filterSelect}
                value={selectedTagValue}
                onChange={(e) => handleTagChange(e.target.value)}
              >
                <option value="">Any</option>
                {activeTag && !matchedTagOption ? (
                  <option value={activeTag}>{activeTag}</option>
                ) : null}
                {tags.map((tag) => (
                  <option key={tag.key} value={tag.label}>
                    {tag.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : null}

        {!collapsed ? (
          <div className={css.settingsUtility}>
            <nav aria-label="Settings links" className={css.utilityStrip}>
              {SETTINGS_SUBLINKS.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-label={item.label}
                  aria-current={route === item.to ? 'page' : undefined}
                  className={`${css.utilityLink} ${route === item.to ? css.active : ''}`}
                  {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
                >
                  <Icon name={item.icon} size={13} />
                  <span>{item.label}</span>
                </Link>
              ))}
            </nav>
          </div>
        ) : null}

        <div className={css.footer}>
          <span className={css.avatar} data-testid="sidebar-avatar">{accountDisplay.initials}</span>
          <span className={css.name} data-testid="sidebar-account-name">{accountDisplay.displayName}</span>
          <button
            type="button"
            aria-label="Theme"
            title={`Theme: ${preferences.theme}`}
            className={css.square}
            onClick={() => onPreferences((p) => ({ ...p, theme: NEXT_THEME[p.theme] }))}
          >
            <Icon name={THEME_ICON[preferences.theme]} size={15} />
          </button>
          <Link
            to="/settings"
            aria-label="Settings"
            className={`${css.square} ${settingsActive ? css.active : ''}`}
            {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
          >
            <Icon name="gear" size={15} strokeWidth={1.8} />
          </Link>
          <Link
            to="/settings"
            aria-label={killLabel}
            className={`${css.square} ${css.power}`}
            {...(onCloseMobile ? { onClick: onCloseMobile } : {})}
          >
            <Icon name="power" size={15} />
            {kill.status === 'error' ? <span className={`${css.killDot} ${css.killUnknown}`} data-testid="kill-switch-unknown" /> : null}
            {kill.data?.on ? <span className={css.killDot} data-testid="kill-switch-on" /> : null}
          </Link>
        </div>

        {!collapsed && onStartResize ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={200}
            aria-valuemax={320}
            aria-valuenow={width ?? 224}
            data-testid="sidebar-splitter"
            className={css.resizeHandle}
            onMouseDown={onStartResize}
            onPointerDown={onStartResize}
            onKeyDown={(e) => {
              if (!onAdjustWidth) return
              if (e.key === 'ArrowRight') {
                e.preventDefault()
                onAdjustWidth(16)
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault()
                onAdjustWidth(-16)
              }
            }}
          />
        ) : null}
      </aside>
    </>
  )
}

/** Compact 5-item bottom tab bar rendered on Phone viewports (<768px) per V2-33 (max 5 tabs for 390px width). */
const MOBILE_NAV: ReadonlyArray<{ to: string; icon: IconName; label: string }> = [
  { to: '/inbox', icon: 'inbox', label: 'Inbox' },
  { to: '/outbox', icon: 'out', label: 'Outbox' },
  { to: '/mybox', icon: 'box', label: 'MyBox' },
  { to: '/calendar', icon: 'calendar', label: 'Calendar' },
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
