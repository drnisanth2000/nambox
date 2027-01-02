// E7: the Settings screen. Kill switch, AI budgets with validation, paired devices, and appearance.
import { useEffect, useRef, useState } from 'react'
import type { BudgetName, Device, PairingCodeResult } from '../../api/contract'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import {
  applyPreferences,
  browserStorage,
  loadPreferences,
  savePreferences,
  type UiPreferences,
} from '../../app/preferences'
import { useApiData } from '../../app/useApiData'
import { ACCENTS } from '../../theme/accents'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { AiPromptsCard } from './AiPromptsCard'
import { AiProviderCard } from './AiProviderCard'
import { DepartmentContextSection } from './DepartmentContextSection'
import { FilingStatusCard } from './FilingStatusCard'
import { GDriveInboxDropCard } from './GDriveInboxDropCard'
import { McpAccessCard } from './McpAccessCard'
import { PillColorsCard } from './PillColorsCard'
import { RollingContextCard } from './RollingContextCard'
import { SendAsCard } from './SendAsCard'
import { ShortcutCard } from './ShortcutCard'
import { TaxonomyCard } from './TaxonomyCard'
import css from './Settings.module.css'

export interface SettingsProps {
  preferences?: UiPreferences
  onPreferences?: (update: (p: UiPreferences) => UiPreferences) => void
}

const THEMES: { key: UiPreferences['theme']; label: string; previewClass: string | undefined }[] = [
  { key: 'light', label: 'Light', previewClass: css.previewLight },
  { key: 'dark', label: 'Dark', previewClass: css.previewDark },
  { key: 'system', label: 'System', previewClass: css.previewSystem },
]

const DENSITIES: { key: UiPreferences['density']; label: string }[] = [
  { key: 'comfortable', label: 'Comfortable' },
  { key: 'compact', label: 'Compact' },
]

const BUDGET_ITEMS: { key: BudgetName; label: string; description: string }[] = [
  { key: 'ordinary', label: 'Ordinary AI', description: 'Monthly cap for everyday suggestions.' },
  { key: 'study', label: 'Study', description: 'Separate monthly cap for side-by-side study calls.' },
]

export function parseBudgetLimit(raw: string): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { ok: false, error: 'Enter a monthly limit above $0.' }
  }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: 'Enter a valid number for the monthly limit.' }
  }
  if (parsed <= 0) {
    return { ok: false, error: 'Monthly limit must be greater than $0.' }
  }
  return { ok: true, value: parsed }
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`
}

function formatDate(iso: string): string {
  return iso.slice(0, 10)
}

function formatExpiryTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function prefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

export function Settings({ preferences, onPreferences }: SettingsProps = {}) {
  const api = useApi()
  const kill = useApiData((a) => a.getKillSwitch(), [])
  const budgets = useApiData((a) => a.getBudgets(), [])
  const devices = useApiData((a) => a.listDevices(), [])
  const setup = useApiData((a) => a.getSetup(), [])

  const [localPrefs, setLocalPrefs] = useState<UiPreferences>(() => loadPreferences(browserStorage()))
  const latestLocal = useRef(localPrefs)

  const [busyKill, setBusyKill] = useState(false)
  const [killError, setKillError] = useState<string | null>(null)

  const [drafts, setDrafts] = useState<Partial<Record<BudgetName, string>>>({})
  const [budgetErrors, setBudgetErrors] = useState<Partial<Record<BudgetName, string>>>({})
  const [savingBudget, setSavingBudget] = useState<BudgetName | null>(null)

  const [confirmingDeviceId, setConfirmingDeviceId] = useState<string | null>(null)
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null)
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const [pairDeviceName, setPairDeviceName] = useState('')
  const [generatingCode, setGeneratingCode] = useState(false)
  const [pairingCode, setPairingCode] = useState<PairingCodeResult | null>(null)
  const [copiedCode, setCopiedCode] = useState(false)

  const activePrefs = preferences ?? localPrefs

  function updatePreferences(update: (p: UiPreferences) => UiPreferences) {
    if (onPreferences) {
      onPreferences(update)
      return
    }
    const next = update(latestLocal.current)
    latestLocal.current = next
    setLocalPrefs(next)
    try {
      const storage = browserStorage()
      if (storage) savePreferences(storage, next)
    } catch {
      // Storage may be full or blocked; the choice still applies for this visit.
    }
    applyPreferences(next, document.documentElement, prefersDark())
  }

  async function toggleKillSwitch() {
    if (kill.status !== 'ready' || !kill.data) return
    const nextOn = !kill.data.on
    setBusyKill(true)
    setKillError(null)
    try {
      await callWrite((key) => api.setKillSwitch(nextOn, key))
    } catch (e) {
      setKillError(errorMessage(e, 'The kill switch could not be updated.'))
    } finally {
      setBusyKill(false)
    }
  }

  async function submitBudget(name: BudgetName, currentLimit: number) {
    const raw = drafts[name] ?? String(currentLimit)
    const parsed = parseBudgetLimit(raw)
    if (!parsed.ok) {
      setBudgetErrors((prev) => ({ ...prev, [name]: parsed.error }))
      return
    }
    setBudgetErrors((prev) => {
      const next = { ...prev }
      delete next[name]
      return next
    })
    setSavingBudget(name)
    try {
      await callWrite((key) => api.changeBudgetLimit(name, parsed.value, key))
      setDrafts((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
    } catch (e) {
      setBudgetErrors((prev) => ({
        ...prev,
        [name]: errorMessage(e, 'The budget limit could not be updated.'),
      }))
    } finally {
      setSavingBudget(null)
    }
  }

  async function confirmRevokeDevice(device: Device) {
    setRevokingDeviceId(device.id)
    setDeviceError(null)
    try {
      await callWrite((key) => api.revokeDevice(device.id, key))
      setConfirmingDeviceId(null)
    } catch (e) {
      setDeviceError(errorMessage(e, 'The device could not be revoked.'))
    } finally {
      setRevokingDeviceId(null)
    }
  }

  const activePairingCodeIdRef = useRef<string | null>(null)
  activePairingCodeIdRef.current = pairingCode?.id ?? null

  useEffect(() => {
    if (!pairingCode) return
    const msLeft = Date.parse(pairingCode.expires_at) - Date.now()
    if (!Number.isFinite(msLeft)) return
    if (msLeft <= 0) {
      setPairingCode((cur) => (cur?.id === pairingCode.id ? null : cur))
      setCopiedCode(false)
      return
    }
    const timer = window.setTimeout(() => {
      setPairingCode((cur) => (cur?.id === pairingCode.id ? null : cur))
      setCopiedCode(false)
    }, msLeft)
    return () => window.clearTimeout(timer)
  }, [pairingCode])

  async function handleGeneratePairingCode() {
    if (generatingCode) return
    setGeneratingCode(true)
    setDeviceError(null)
    setPairingCode(null)
    setCopiedCode(false)
    try {
      const created = await api.createPairingCode(pairDeviceName.trim() || undefined)
      setPairingCode(created)
    } catch (e) {
      setDeviceError(errorMessage(e, 'Could not generate a pairing code right now.'))
    } finally {
      setGeneratingCode(false)
    }
  }

  async function handleCopyPairingCode() {
    if (!pairingCode) return
    const targetId = pairingCode.id
    const targetCode = pairingCode.code
    setDeviceError(null)
    try {
      await navigator.clipboard.writeText(targetCode)
      if (activePairingCodeIdRef.current === targetId) {
        setCopiedCode(true)
      }
    } catch {
      if (activePairingCodeIdRef.current === targetId) {
        setDeviceError('Could not copy to clipboard — please select and copy the code manually.')
      }
    }
  }

  const currentAccent = ACCENTS.find((a) => a.key === activePrefs.accent) ?? ACCENTS[0]!
  const workspaceNames = setup.data?.workspaces.map((w) => w.name).filter((n) => n.trim().length > 0)
  const hasActiveMacDevice = devices.data?.some((d) => d.device_kind === 'helper' && d.revoked_at === null) ?? false

  return (
    <div>
      <ScreenHeader eyebrow="SETTINGS" title="Settings" />

      <div className={css.grid}>
        <div className={css.column}>
          <section className={css.card} aria-labelledby="settings-kill-switch">
            <div className={css.rowBetween}>
              <h2 id="settings-kill-switch" className={css.cardTitle}>
                Kill switch
              </h2>
              {kill.status === 'ready' && kill.data ? (
                <span className={`${css.badge} ${kill.data.on ? css.badgeDanger : css.badgeOk}`}>
                  {kill.data.on ? 'On' : 'Off'}
                </span>
              ) : null}
            </div>
            <p className={css.cardLead}>
              When on, outside actions cannot be approved or sent. Refusals and your own edits still work.
            </p>
            {kill.status === 'error' ? (
              <p role="alert" className={css.error}>
                The kill switch status could not load.
              </p>
            ) : kill.data ? (
              <div className={css.rowBetween}>
                <span className={css.meta}>
                  {kill.data.changed_at ? `Changed ${formatDate(kill.data.changed_at)}` : 'Never changed'}
                </span>
                <button
                  type="button"
                  className={`${css.button} ${kill.data.on ? css.primaryButton : css.dangerButton}`}
                  disabled={busyKill}
                  onClick={() => void toggleKillSwitch()}
                >
                  {kill.data.on ? 'Turn kill switch off' : 'Turn kill switch on'}
                </button>
              </div>
            ) : (
              <p className={css.meta}>Loading…</p>
            )}
            {killError ? (
              <p role="alert" className={css.error}>
                {killError}
              </p>
            ) : null}
          </section>

          <SendAsCard workspaceNames={workspaceNames} />

          <AiProviderCard />

          <AiPromptsCard />

          <section className={css.card} aria-labelledby="settings-budgets">
            <h2 id="settings-budgets" className={css.cardTitle}>
              AI budgets
            </h2>
            <p className={css.cardLead}>
              Monthly spend caps. When one budget reaches its limit, only that budget pauses.
            </p>
            {budgets.status === 'error' ? (
              <p role="alert" className={css.error}>
                The AI budgets could not load.
              </p>
            ) : budgets.data ? (
              <div className={css.budgetList}>
                {BUDGET_ITEMS.map((item) => {
                  const budget = budgets.data![item.key]
                  const hasQuestion = budgets.data!.questions.some((q) => q.budget === item.key)
                  const nearLimit = !budget.paused && budget.spent_usd >= budget.limit_usd * budget.warn_at
                  const inputId = `budget-limit-${item.key}`
                  const headingId = `budget-heading-${item.key}`
                  const statusLabel = budget.paused ? 'Paused' : nearLimit ? 'Near limit' : 'Active'
                  const badgeClass = budget.paused ? css.badgeDanger : nearLimit ? '' : css.badgeOk

                  return (
                    <section key={item.key} className={css.budgetItem} aria-labelledby={headingId}>
                      <div className={css.rowBetween}>
                        <h3 id={headingId} className={css.cardTitle}>
                          {item.label}
                        </h3>
                        <span className={`${css.badge} ${badgeClass}`}>{statusLabel}</span>
                      </div>
                      <div className={css.meta}>{item.description}</div>
                      <div className={css.budgetStats}>
                        <span>Spent: {formatUsd(budget.spent_usd)}</span>
                        <span>Limit: {formatUsd(budget.limit_usd)}</span>
                      </div>
                      {hasQuestion ? (
                        <div className={css.meta} style={{ marginTop: 4 }}>
                          Limit reached — raise the limit or wait until next month.
                        </div>
                      ) : null}
                      <form
                        className={css.budgetForm}
                        onSubmit={(e) => {
                          e.preventDefault()
                          void submitBudget(item.key, budget.limit_usd)
                        }}
                      >
                        <div className={css.field}>
                          <label htmlFor={inputId} className={css.fieldLabel}>
                            Monthly limit (USD)
                          </label>
                          <input
                            id={inputId}
                            type="text"
                            inputMode="decimal"
                            className={css.input}
                            value={drafts[item.key] ?? String(budget.limit_usd)}
                            onChange={(e) => {
                              const value = e.target.value
                              setDrafts((prev) => ({ ...prev, [item.key]: value }))
                              if (budgetErrors[item.key]) {
                                setBudgetErrors((prev) => {
                                  const next = { ...prev }
                                  delete next[item.key]
                                  return next
                                })
                              }
                            }}
                          />
                        </div>
                        <button
                          type="submit"
                          className={`${css.button} ${css.primaryButton}`}
                          disabled={savingBudget === item.key}
                        >
                          Save
                        </button>
                      </form>
                      {budgetErrors[item.key] ? (
                        <p role="alert" className={css.error}>
                          {budgetErrors[item.key]}
                        </p>
                      ) : null}
                    </section>
                  )
                })}
              </div>
            ) : (
              <p className={css.meta}>Loading…</p>
            )}
          </section>

          <section className={css.card} aria-labelledby="settings-devices">
            <h2 id="settings-devices" className={css.cardTitle}>
              Paired devices
            </h2>
            <p className={css.cardLead}>
              Mac helpers paired with this server. Revoking a device cuts off its access immediately.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleGeneratePairingCode()
              }}
              style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}
            >
              <input
                type="text"
                aria-label="Mac device name"
                placeholder="Default Mac name (optional; Mac app name takes precedence)"
                maxLength={80}
                value={pairDeviceName}
                disabled={generatingCode}
                onChange={(e) => setPairDeviceName(e.target.value)}
                style={{ flex: '1 1 180px', padding: '6px 10px', borderRadius: 6, border: '1px solid var(--hairline)', background: 'transparent', color: 'var(--text)', font: 'inherit', fontSize: 13 }}
              />
              <button
                type="submit"
                className={css.button}
                disabled={generatingCode}
              >
                {generatingCode ? 'Generating…' : 'Generate pairing code'}
              </button>
            </form>
            {pairingCode ? (
              <div className={css.confirmBar} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginBottom: 12 }}>
                <div role="status" className={css.meta}>
                  One-time pairing code generated (default label: <strong>{pairingCode.device_name}</strong>; expires at {formatExpiryTime(pairingCode.expires_at)}). Paste into <strong>NamBox → Pair This Mac…</strong> (the name entered on your Mac, or its hostname, takes precedence):
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <code data-testid="pairing-code-value" style={{ flex: 1, padding: '6px 10px', borderRadius: 6, border: '1px solid var(--hairline)', fontFamily: 'monospace', fontSize: 13, wordBreak: 'break-all' }}>
                    {pairingCode.code}
                  </code>
                  <button
                    type="button"
                    className={css.button}
                    onClick={() => void handleCopyPairingCode()}
                  >
                    {copiedCode ? 'Copied' : 'Copy code'}
                  </button>
                  <button
                    type="button"
                    className={css.ghostButton}
                    onClick={() => {
                      setPairingCode(null)
                      setCopiedCode(false)
                      setDeviceError(null)
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ) : null}
            {devices.status === 'error' ? (
              <p role="alert" className={css.error}>
                Paired devices could not load.
              </p>
            ) : devices.data ? (
              devices.data.length === 0 ? (
                <p className={css.meta}>No paired devices.</p>
              ) : (
                <ul className={css.deviceList} aria-label="Paired devices">
                  {devices.data.map((device) => {
                    const active = device.revoked_at === null
                    const confirming = confirmingDeviceId === device.id
                    const revoking = revokingDeviceId === device.id
                    return (
                      <li key={device.id} className={css.deviceItem}>
                        <div className={css.rowBetween}>
                          <div>
                            <div className={css.deviceName}>{device.name}</div>
                            <div className={css.meta}>
                              Paired {formatDate(device.paired_at)} ·{' '}
                              {device.last_seen_at ? `Last seen ${formatDate(device.last_seen_at)}` : 'Never seen'}
                              {device.revoked_at ? ` · Revoked ${formatDate(device.revoked_at)}` : ''}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span className={`${css.badge} ${active ? css.badgeOk : css.badgeMuted}`}>
                              {active ? 'Active' : 'Revoked'}
                            </span>
                            {active && !confirming ? (
                              <button
                                type="button"
                                className={`${css.button} ${css.dangerButton}`}
                                onClick={() => {
                                  setDeviceError(null)
                                  setConfirmingDeviceId(device.id)
                                }}
                              >
                                Revoke
                              </button>
                            ) : null}
                          </div>
                        </div>
                        {active && confirming ? (
                          <div className={css.confirmBar}>
                            <span className={css.meta} style={{ flex: 1 }}>
                              Revoke access for {device.name}?
                            </span>
                            <button
                              type="button"
                              className={`${css.button} ${css.dangerButton}`}
                              disabled={revoking}
                              onClick={() => void confirmRevokeDevice(device)}
                            >
                              Confirm revoke
                            </button>
                            <button
                              type="button"
                              className={css.ghostButton}
                              disabled={revoking}
                              onClick={() => setConfirmingDeviceId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )
            ) : (
              <p className={css.meta}>Loading…</p>
            )}
            {deviceError ? (
              <p role="alert" className={css.error}>
                {deviceError}
              </p>
            ) : null}
          </section>
        </div>

        <div className={css.column}>
          <FilingStatusCard hasActiveMacDevice={hasActiveMacDevice} />

          <GDriveInboxDropCard />

          <TaxonomyCard />

          <RollingContextCard />

          <DepartmentContextSection />

          <ShortcutCard />

          <McpAccessCard workspaceNames={workspaceNames} />

          <section className={css.card} aria-labelledby="settings-theme">
            <h2 id="settings-theme" className={css.cardTitle}>
              Theme
            </h2>
            <p className={css.cardLead}>Follows your Mac unless you pin it.</p>
            <div className={css.themeGrid} role="group" aria-label="Theme">
              {THEMES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={css.themeOption}
                  aria-pressed={activePrefs.theme === t.key}
                  onClick={() => updatePreferences((p) => ({ ...p, theme: t.key }))}
                >
                  <span className={`${css.swatchPreview} ${t.previewClass}`} aria-hidden="true">
                    {t.key === 'system' ? (
                      <>
                        <span />
                        <span />
                      </>
                    ) : null}
                  </span>
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
          </section>

          <section className={css.card} aria-labelledby="settings-accent">
            <h2 id="settings-accent" className={css.cardTitle}>
              Accent colour
            </h2>
            <p className={css.cardLead}>
              Colours the active item, links and the approve button. Nothing else changes.
            </p>
            <div className={css.swatches} role="group" aria-label="Accent colour">
              {ACCENTS.map((a) => (
                <button
                  key={a.key}
                  type="button"
                  className={css.swatch}
                  aria-label={a.label}
                  aria-pressed={activePrefs.accent === a.key}
                  title={a.label}
                  style={{ background: a.hex }}
                  onClick={() => updatePreferences((p) => ({ ...p, accent: a.key }))}
                />
              ))}
            </div>
            <div className={css.accentReadout}>
              <span>{currentAccent.label}</span>
              <span className={css.mono}>{currentAccent.hex}</span>
            </div>
          </section>

          <PillColorsCard
            preferences={activePrefs}
            onUpdate={updatePreferences}
            workspaceNames={workspaceNames}
          />

          <section className={css.card} aria-labelledby="settings-density">
            <h2 id="settings-density" className={css.cardTitle}>
              Density
            </h2>
            <p className={css.cardLead}>Saved on this device only.</p>
            <div className={css.segmented} role="group" aria-label="Density">
              {DENSITIES.map((d) => (
                <button
                  key={d.key}
                  type="button"
                  className={css.segment}
                  aria-pressed={activePrefs.density === d.key}
                  onClick={() => updatePreferences((p) => ({ ...p, density: d.key }))}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </section>

          <section className={css.card} aria-labelledby="settings-accounting-pack" data-testid="settings-accounting-pack-card">
            <h2 id="settings-accounting-pack" className={css.cardTitle}>
              Accounting &amp; Finance pack
            </h2>
            <p className={css.cardLead}>
              Show the dedicated Finance tab in the left sidebar for invoices, bank statements, reconciliation, and learned Imprint layouts.
            </p>
            <div className={css.segmented} role="group" aria-label="Accounting pack visibility">
              <button
                type="button"
                className={css.segment}
                aria-pressed={activePrefs.accountingPackEnabled !== false}
                data-testid="accounting-pack-on"
                onClick={() => updatePreferences((p) => ({ ...p, accountingPackEnabled: true }))}
              >
                Enabled
              </button>
              <button
                type="button"
                className={css.segment}
                aria-pressed={activePrefs.accountingPackEnabled === false}
                data-testid="accounting-pack-off"
                onClick={() => updatePreferences((p) => ({ ...p, accountingPackEnabled: false }))}
              >
                Hidden
              </button>
            </div>
          </section>

          <section className={css.card} aria-labelledby="settings-creator-pack" data-testid="settings-creator-pack-card">
            <h2 id="settings-creator-pack" className={css.cardTitle}>
              Creator Studio pack
            </h2>
            <p className={css.cardLead}>
              Show the Creator Studio tab in the left sidebar for the 6-module content studio, 10-step pipeline guide, and engagement triage.
            </p>
            <div className={css.segmented} role="group" aria-label="Creator pack visibility">
              <button
                type="button"
                className={css.segment}
                aria-pressed={activePrefs.creatorPackEnabled === true}
                data-testid="creator-pack-on"
                onClick={() => updatePreferences((p) => ({ ...p, creatorPackEnabled: true }))}
              >
                Enabled
              </button>
              <button
                type="button"
                className={css.segment}
                aria-pressed={activePrefs.creatorPackEnabled !== true}
                data-testid="creator-pack-off"
                onClick={() => updatePreferences((p) => ({ ...p, creatorPackEnabled: false }))}
              >
                Hidden
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
