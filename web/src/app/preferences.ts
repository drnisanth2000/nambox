import { ACCENTS, type AccentKey } from '../theme/accents'

export type PillColorKey = 'sky' | 'teal' | 'violet' | 'amber' | 'rose' | 'emerald' | 'indigo' | 'slate'

export interface PillColorSpec {
  key: PillColorKey
  label: string
  bg: string
  fg: string
  bgDark: string
  fgDark: string
}

export const PILL_COLORS: readonly PillColorSpec[] = [
  { key: 'sky', label: 'Sky', bg: '#E0F2FE', fg: '#0369A1', bgDark: '#0C4A6E', fgDark: '#BAE6FD' },
  { key: 'teal', label: 'Teal', bg: '#CCFBF1', fg: '#0F766E', bgDark: '#134E4A', fgDark: '#99F6E4' },
  { key: 'violet', label: 'Violet', bg: '#EDE9FE', fg: '#6D28D9', bgDark: '#4C1D95', fgDark: '#DDD6FE' },
  { key: 'amber', label: 'Amber', bg: '#FEF3C7', fg: '#B45309', bgDark: '#78350F', fgDark: '#FDE68A' },
  { key: 'rose', label: 'Rose', bg: '#FFE4E6', fg: '#BE123C', bgDark: '#881337', fgDark: '#FECDD3' },
  { key: 'emerald', label: 'Emerald', bg: '#D1FAE5', fg: '#047857', bgDark: '#064E3B', fgDark: '#A7F3D0' },
  { key: 'indigo', label: 'Indigo', bg: '#E0E7FF', fg: '#4338CA', bgDark: '#312E81', fgDark: '#C7D2FE' },
  { key: 'slate', label: 'Slate', bg: '#E2E8F0', fg: '#334155', bgDark: '#334155', fgDark: '#E2E8F0' },
]

const PILL_COLOR_KEYS: readonly PillColorKey[] = PILL_COLORS.map((c) => c.key)

export interface PillColorPreferences {
  email: PillColorKey
  quickCapture: PillColorKey
  workspaces: Record<string, PillColorKey>
}

export const DEFAULT_PILL_COLORS: PillColorPreferences = {
  email: 'sky',
  quickCapture: 'amber',
  workspaces: {
    Clinic: 'teal',
    Company: 'indigo',
    Personal: 'violet',
  },
}

// Per-device UI preferences. They live in localStorage and never go through
// the api: they are not records (design §12 drift row 3).
export type UiPreferences = {
  theme: 'system' | 'light' | 'dark'
  accent: AccentKey
  density: 'comfortable' | 'compact'
  sidebarCollapsed: boolean
  pillColors: PillColorPreferences
  accountingPackEnabled: boolean
  creatorPackEnabled?: boolean
}

export const DEFAULT_PREFERENCES: UiPreferences = {
  theme: 'system',
  accent: 'harbour_blue',
  density: 'comfortable',
  sidebarCollapsed: false,
  pillColors: DEFAULT_PILL_COLORS,
  accountingPackEnabled: true,
}

const STORAGE_KEY = 'nambox.ui-preferences'

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

function cloneDefaultPreferences(): UiPreferences {
  return {
    ...DEFAULT_PREFERENCES,
    pillColors: {
      email: DEFAULT_PILL_COLORS.email,
      quickCapture: DEFAULT_PILL_COLORS.quickCapture,
      workspaces: { ...DEFAULT_PILL_COLORS.workspaces },
    },
  }
}

function parsePillColors(raw: unknown): PillColorPreferences {
  const base: PillColorPreferences = {
    email: DEFAULT_PILL_COLORS.email,
    quickCapture: DEFAULT_PILL_COLORS.quickCapture,
    workspaces: { ...DEFAULT_PILL_COLORS.workspaces },
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return base
  }
  const obj = raw as Record<string, unknown>
  const email = pick(obj.email, PILL_COLOR_KEYS, base.email)
  const quickCapture = pick(obj.quickCapture, PILL_COLOR_KEYS, base.quickCapture)
  const workspaces: Record<string, PillColorKey> = { ...base.workspaces }
  if (typeof obj.workspaces === 'object' && obj.workspaces !== null && !Array.isArray(obj.workspaces)) {
    for (const [key, val] of Object.entries(obj.workspaces as Record<string, unknown>)) {
      const cleanKey = key.trim()
      if (!cleanKey || cleanKey.length > 60) continue
      if (PILL_COLOR_KEYS.includes(val as PillColorKey)) {
        workspaces[cleanKey] = val as PillColorKey
      }
    }
  }
  return { email, quickCapture, workspaces }
}

export function getPillColorSpec(key: PillColorKey): PillColorSpec {
  return PILL_COLORS.find((c) => c.key === key) ?? PILL_COLORS[0]!
}

export function getWorkspacePillColor(prefs: UiPreferences, workspace: string): PillColorSpec {
  const trimmed = workspace.trim()
  const direct = prefs.pillColors.workspaces[trimmed]
  if (direct) return getPillColorSpec(direct)
  const lower = trimmed.toLowerCase()
  for (const [k, v] of Object.entries(prefs.pillColors.workspaces)) {
    if (k.toLowerCase() === lower) return getPillColorSpec(v)
  }
  return getPillColorSpec('slate')
}

function workspaceSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** localStorage, or null when the browser blocks it: its getter can throw a SecurityError. */
export function browserStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function loadPreferences(storage: Storage | null): UiPreferences {
  if (storage === null) return cloneDefaultPreferences()
  let parsed: unknown
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (raw === null) return cloneDefaultPreferences()
    parsed = JSON.parse(raw)
  } catch {
    return cloneDefaultPreferences()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return cloneDefaultPreferences()
  }
  const o = parsed as Record<string, unknown>
  const d = DEFAULT_PREFERENCES
  return {
    theme: pick(o.theme, ['system', 'light', 'dark'], d.theme),
    accent: pick(o.accent, ACCENTS.map((a) => a.key), d.accent),
    density: pick(o.density, ['comfortable', 'compact'], d.density),
    sidebarCollapsed: typeof o.sidebarCollapsed === 'boolean' ? o.sidebarCollapsed : d.sidebarCollapsed,
    pillColors: parsePillColors(o.pillColors),
    accountingPackEnabled: typeof o.accountingPackEnabled === 'boolean' ? o.accountingPackEnabled : d.accountingPackEnabled,
    ...(typeof o.creatorPackEnabled === 'boolean' ? { creatorPackEnabled: o.creatorPackEnabled } : {}),
  }
}

export function savePreferences(storage: Storage, p: UiPreferences): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(p))
}

export function applyPreferences(p: UiPreferences, root: HTMLElement, prefersDark: boolean): void {
  const dark = p.theme === 'dark' || (p.theme === 'system' && prefersDark)
  const hex = ACCENTS.find((a) => a.key === p.accent)?.hex ?? '#1E63E9'
  let accent = hex
  if (dark) {
    accent = p.accent === 'harbour_blue' ? '#6CA6FF' : `color-mix(in oklab, ${hex} 65%, white)`
  }
  root.dataset.theme = dark ? 'dark' : 'light'
  root.dataset.density = p.density
  root.style.setProperty('--accent', accent)

  const emailSpec = getPillColorSpec(p.pillColors.email)
  const captureSpec = getPillColorSpec(p.pillColors.quickCapture)
  root.style.setProperty('--pill-email-bg', dark ? emailSpec.bgDark : emailSpec.bg)
  root.style.setProperty('--pill-email-fg', dark ? emailSpec.fgDark : emailSpec.fg)
  root.style.setProperty('--pill-capture-bg', dark ? captureSpec.bgDark : captureSpec.bg)
  root.style.setProperty('--pill-capture-fg', dark ? captureSpec.fgDark : captureSpec.fg)

  for (const [wsName, colorKey] of Object.entries(p.pillColors.workspaces)) {
    const slug = workspaceSlug(wsName)
    if (!slug) continue
    const spec = getPillColorSpec(colorKey)
    root.style.setProperty(`--pill-ws-${slug}-bg`, dark ? spec.bgDark : spec.bg)
    root.style.setProperty(`--pill-ws-${slug}-fg`, dark ? spec.fgDark : spec.fg)
  }
}
