import type { ReactNode } from 'react'

export function ScreenHeader({ eyebrow, title, right }: { eyebrow: string; title: string; right?: ReactNode }) {
  return (
    <header style={{ display: 'flex', alignItems: 'flex-end', flexWrap: 'wrap', gap: 12, marginBottom: 20 }}>
      <div style={{ flex: '1 1 160px', minWidth: 0 }}>
        <div style={{ fontSize: 10.5, fontWeight: 600, letterSpacing: 1, color: 'var(--label)' }}>{eyebrow}</div>
        <h1 style={{ margin: '4px 0 0', fontSize: 24, fontWeight: 600, color: 'var(--text)' }}>{title}</h1>
      </div>
      {right}
    </header>
  )
}
