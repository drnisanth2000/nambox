import { ScreenHeader } from '../ui/ScreenHeader'

const EYEBROWS: Record<string, string> = { Today: 'THE GATE', Outbox: 'OUTBOX', Settings: 'SETTINGS' }

export function Placeholder({ name }: { name: string }) {
  return (
    <div>
      <ScreenHeader eyebrow={EYEBROWS[name] ?? name.toUpperCase()} title={name} />
      <p style={{ color: 'var(--text-2)' }}>This screen arrives with its own plan.</p>
    </div>
  )
}
