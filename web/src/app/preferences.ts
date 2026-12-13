import { ACCENTS, type AccentKey } from '../theme/accents'

// Per-device UI preferences. They live in localStorage and never go through
// the api: they are not records (design §12 drift row 3).
export type UiPreferences = {
  theme: 'system' | 'light' | 'dark'
  accent: AccentKey
  density: 'comfortable' | 'compact'
  sidebarCollapsed: boolean
}

export const DEFAULT_PREFERENCES: UiPreferences = {
  theme: 'system',
  accent: 'harbour_blue',
  density: 'comfortable',
  sidebarCollapsed: false,
}

const STORAGE_KEY = 'nambox.ui-preferences'

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

export function loadPreferences(storage: Storage): UiPreferences {
  let parsed: unknown
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (raw === null) return { ...DEFAULT_PREFERENCES }
    parsed = JSON.parse(raw)
  } catch {
    return { ...DEFAULT_PREFERENCES }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ...DEFAULT_PREFERENCES }
  }
  const o = parsed as Record<string, unknown>
  const d = DEFAULT_PREFERENCES
  return {
    theme: pick(o.theme, ['system', 'light', 'dark'], d.theme),
    accent: pick(o.accent, ACCENTS.map((a) => a.key), d.accent),
    density: pick(o.density, ['comfortable', 'compact'], d.density),
    sidebarCollapsed: typeof o.sidebarCollapsed === 'boolean' ? o.sidebarCollapsed : d.sidebarCollapsed,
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
}
