// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  applyPreferences,
  DEFAULT_PILL_COLORS,
  DEFAULT_PREFERENCES,
  getWorkspacePillColor,
  loadPreferences,
  savePreferences,
  type UiPreferences,
} from './preferences'

const KEY = 'nambox.ui-preferences'

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial))
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, v),
  }
}

describe('UI preferences', () => {
  it('corrupt JSON falls back to defaults', () => {
    expect(loadPreferences(memoryStorage({ [KEY]: '{not json' }))).toEqual(DEFAULT_PREFERENCES)
  })

  it('missing key gives defaults', () => {
    expect(loadPreferences(memoryStorage())).toEqual(DEFAULT_PREFERENCES)
  })

  it('a storage that throws gives defaults', () => {
    const broken = { getItem: () => { throw new Error('blocked') } } as unknown as Storage
    expect(loadPreferences(broken)).toEqual(DEFAULT_PREFERENCES)
  })

  it('unknown accent falls back field by field', () => {
    const storage = memoryStorage({ [KEY]: '{"accent":"pink","theme":"dark"}' })
    const p = loadPreferences(storage)
    expect(p.theme).toBe('dark')
    expect(p.accent).toBe('harbour_blue')
    expect(p.density).toBe('comfortable')
    expect(p.sidebarCollapsed).toBe(false)
    expect(p.pillColors).toEqual(DEFAULT_PILL_COLORS)
  })

  it('wrong field types fall back', () => {
    const storage = memoryStorage({
      [KEY]: '{"sidebarCollapsed":"yes","density":3,"pillColors":{"email":"neon","workspaces":{"Clinic":"invalid"}}}',
    })
    expect(loadPreferences(storage)).toEqual(DEFAULT_PREFERENCES)
  })

  it('round trip including custom pill colors', () => {
    const storage = memoryStorage()
    const p: UiPreferences = {
      theme: 'light',
      accent: 'claret',
      density: 'compact',
      sidebarCollapsed: true,
      pillColors: {
        email: 'emerald',
        quickCapture: 'rose',
        workspaces: {
          Clinic: 'sky',
          Company: 'amber',
          Personal: 'teal',
        },
      },
      accountingPackEnabled: false,
    }
    savePreferences(storage, p)
    expect(loadPreferences(storage)).toEqual(p)
  })

  it('system theme follows prefersDark', () => {
    const root = document.createElement('div')
    applyPreferences(DEFAULT_PREFERENCES, root, true)
    expect(root.dataset.theme).toBe('dark')
    applyPreferences(DEFAULT_PREFERENCES, root, false)
    expect(root.dataset.theme).toBe('light')
  })

  it('sets density, accent, and pill CSS variables per theme', () => {
    const root = document.createElement('div')
    applyPreferences({ ...DEFAULT_PREFERENCES, theme: 'dark', density: 'compact' }, root, false)
    expect(root.dataset.density).toBe('compact')
    expect(root.style.getPropertyValue('--accent')).toBe('#6CA6FF')
    expect(root.style.getPropertyValue('--pill-email-bg')).toBe('#0C4A6E')
    expect(root.style.getPropertyValue('--pill-capture-bg')).toBe('#78350F')
    expect(root.style.getPropertyValue('--pill-ws-clinic-bg')).toBe('#134E4A')

    applyPreferences({ ...DEFAULT_PREFERENCES, theme: 'dark', accent: 'forest' }, root, false)
    expect(root.style.getPropertyValue('--accent')).toBe('color-mix(in oklab, #15803D 65%, white)')

    applyPreferences({ ...DEFAULT_PREFERENCES, theme: 'light', accent: 'forest' }, root, true)
    expect(root.style.getPropertyValue('--accent')).toBe('#15803D')
    expect(root.style.getPropertyValue('--pill-email-bg')).toBe('#E0F2FE')
    expect(root.style.getPropertyValue('--pill-capture-bg')).toBe('#FEF3C7')
    expect(root.style.getPropertyValue('--pill-ws-clinic-bg')).toBe('#CCFBF1')

    expect(getWorkspacePillColor(DEFAULT_PREFERENCES, 'clinic').key).toBe('teal')
    expect(getWorkspacePillColor(DEFAULT_PREFERENCES, 'Unknown').key).toBe('slate')
  })
})
