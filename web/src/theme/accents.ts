export type AccentKey =
  | 'harbour_blue'
  | 'deep_teal'
  | 'violet'
  | 'burnt_orange'
  | 'forest'
  | 'claret'
  | 'slate'

export const ACCENTS: { key: AccentKey; label: string; hex: string }[] = [
  { key: 'harbour_blue', label: 'Harbour blue', hex: '#1E63E9' },
  { key: 'deep_teal', label: 'Deep teal', hex: '#0F766E' },
  { key: 'violet', label: 'Violet', hex: '#7C3AED' },
  { key: 'burnt_orange', label: 'Burnt orange', hex: '#C2410C' },
  { key: 'forest', label: 'Forest', hex: '#15803D' },
  { key: 'claret', label: 'Claret', hex: '#9F1239' },
  { key: 'slate', label: 'Slate', hex: '#334155' },
]
