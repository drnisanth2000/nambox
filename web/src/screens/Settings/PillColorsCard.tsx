// Staging QA (#11): Soft pill color customization for Workspaces, Email, and Quick Capture.
import {
  getPillColorSpec,
  PILL_COLORS,
  type PillColorKey,
  type UiPreferences,
} from '../../app/preferences'
import css from './Settings.module.css'

export interface PillColorsCardProps {
  preferences: UiPreferences
  onUpdate: (update: (p: UiPreferences) => UiPreferences) => void
  workspaceNames?: readonly string[]
}

const DEFAULT_WORKSPACES = ['Clinic', 'Company', 'Personal'] as const

interface ColorRowProps {
  label: string
  selected: PillColorKey
  onSelect: (key: PillColorKey) => void
}

function PillColorRow({ label, selected, onSelect }: ColorRowProps) {
  const spec = getPillColorSpec(selected)
  return (
    <div className={css.pillRow}>
      <span
        className={css.pillPreview}
        style={{ backgroundColor: spec.bg, color: spec.fg }}
      >
        {label}
      </span>
      <div className={css.pillPalette} role="group" aria-label={`${label} pill colour`}>
        {PILL_COLORS.map((color) => (
          <button
            key={color.key}
            type="button"
            className={css.pillDot}
            aria-label={`${label} ${color.label}`}
            aria-pressed={selected === color.key}
            title={color.label}
            style={{ backgroundColor: color.bg, borderColor: color.fg }}
            onClick={() => onSelect(color.key)}
          />
        ))}
      </div>
    </div>
  )
}

export function PillColorsCard({ preferences, onUpdate, workspaceNames }: PillColorsCardProps) {
  const workspaces = workspaceNames && workspaceNames.length > 0
    ? [...new Set([...workspaceNames, ...DEFAULT_WORKSPACES])]
    : [...DEFAULT_WORKSPACES]

  return (
    <section className={css.card} aria-labelledby="settings-pill-colours">
      <h2 id="settings-pill-colours" className={css.cardTitle}>
        Pill colours
      </h2>
      <p className={css.cardLead}>
        Soft badge colours saved in your preferences for source and workspace pills.
      </p>

      <div className={css.pillGroup}>
        <div className={css.fieldLabel}>Sources</div>
        <PillColorRow
          label="Email"
          selected={preferences.pillColors.email}
          onSelect={(key) =>
            onUpdate((p) => ({
              ...p,
              pillColors: { ...p.pillColors, email: key },
            }))
          }
        />
        <PillColorRow
          label="Quick Capture"
          selected={preferences.pillColors.quickCapture}
          onSelect={(key) =>
            onUpdate((p) => ({
              ...p,
              pillColors: { ...p.pillColors, quickCapture: key },
            }))
          }
        />

        <div className={css.fieldLabel} style={{ marginTop: 8 }}>Workspaces</div>
        {workspaces.map((ws) => {
          const current = preferences.pillColors.workspaces[ws] ?? 'slate'
          return (
            <PillColorRow
              key={ws}
              label={ws}
              selected={current}
              onSelect={(key) =>
                onUpdate((p) => ({
                  ...p,
                  pillColors: {
                    ...p.pillColors,
                    workspaces: {
                      ...p.pillColors.workspaces,
                      [ws]: key,
                    },
                  },
                }))
              }
            />
          )
        })}
      </div>
    </section>
  )
}
