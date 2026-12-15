import { ScreenHeader } from '../ui/ScreenHeader'

const EYEBROWS: Record<string, string> = {
  Today: 'THE GATE', Outbox: 'OUTBOX', Settings: 'SETTINGS', Inbox: 'INBOX', Approvals: 'APPROVALS',
  'Clean-up': 'CLEAN-UP', Rules: 'RULES', 'First-run setup': 'SET UP',
}

export function Placeholder({ name }: { name: string }) {
  return (
    <div>
      <ScreenHeader eyebrow={EYEBROWS[name] ?? name.toUpperCase()} title={name} />
      <p style={{ color: 'var(--text-2)' }}>This screen arrives with its own plan.</p>
    </div>
  )
}
