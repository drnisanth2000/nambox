// R9: Central Settings → Workspaces, Labels & Tags manager (rename, pastel color, merge, archive, inline creation).
import { useEffect, useState } from 'react'
import {
  fetchTaxonomySettings,
  saveTaxonomySettings,
  type RecipientProfile,
  type TaxonomyConfig,
  type TaxonomyItem,
} from '../../api/settings'
import { useNotifyWrite } from '../../app/ApiContext'
import { TagChipInput } from '../../components/TagChipInput/TagChipInput'
import css from './Settings.module.css'

type TaxonomyGroup = 'workspaces' | 'tags' | 'nb_labels'

const PASTEL_SWATCHES = ['#E8F0FE', '#DFF3E9', '#FDEFD0', '#FAE7E7', '#EDE6FB', '#E2F2F8'] as const

const GROUP_LABELS: Record<TaxonomyGroup, { title: string; placeholder: string }> = {
  workspaces: { title: 'Workspaces', placeholder: 'Add workspace + Enter or ,' },
  tags: { title: 'NB Tags', placeholder: 'Add tag + Enter or ,' },
  nb_labels: { title: 'NB Labels', placeholder: 'Add label + Enter or ,' },
}

const DEFAULT_CONFIG: TaxonomyConfig = {
  workspaces: [
    { id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false },
    { id: 'ws-personal', name: 'Personal', color: '#DFF3E9', archived: false },
    { id: 'ws-home-bills', name: 'Home & Bills', color: '#FDEFD0', archived: false },
    { id: 'ws-education', name: 'Education', color: '#EDE6FB', archived: false },
  ],
  tags: [
    { id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false },
    { id: 'tag-tax', name: 'Tax', color: '#FAE7E7', archived: false },
    { id: 'tag-finance', name: 'Finance', color: '#DFF3E9', archived: false },
    { id: 'tag-credentials', name: 'Credentials', color: '#EDE6FB', archived: false },
  ],
  nb_labels: [
    { id: 'lbl-needs-reply', name: 'Needs reply', color: '#E8F0FE', archived: false },
    { id: 'lbl-waiting', name: 'Waiting on', color: '#FDEFD0', archived: false },
    { id: 'lbl-filed', name: 'Filed', color: '#DFF3E9', archived: false },
  ],
  recipient_profiles: [],
}

export function TaxonomyCard() {
  const notifyWrite = useNotifyWrite()
  const [config, setConfig] = useState<TaxonomyConfig>(DEFAULT_CONFIG)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [mergeTarget, setMergeTarget] = useState<Record<string, string>>({})
  const [rawAddressDrafts, setRawAddressDrafts] = useState<Record<string, string>>({})

  useEffect(() => {
    let active = true
    setLoadError(null)
    void fetchTaxonomySettings()
      .then((loaded) => {
        if (active && loaded && Array.isArray(loaded.workspaces)) {
          setConfig(loaded)
          setRawAddressDrafts({})
        }
      })
      .catch((err) => {
        if (!active) return
        const msg = err instanceof Error ? err.message : 'Could not load taxonomy settings.'
        // Allow silent fallback only in offline/stand-in mode where route is 404/not built
        if (/\(404\)|not built/i.test(msg)) return
        setLoadError(msg)
      })
    return () => { active = false }
  }, [loadAttempt])

  const updateGroup = (group: TaxonomyGroup, updater: (items: TaxonomyItem[]) => TaxonomyItem[]) => {
    setConfig((prev) => ({ ...prev, [group]: updater(prev[group]) }))
    setNotice(null)
    setError(null)
  }

  const handleChipChange = (group: TaxonomyGroup, nextNames: string[]) => {
    updateGroup(group, (existing) => {
      const byLower = new Map(existing.map((it) => [it.name.toLowerCase(), it]))
      const usedIds = new Set(existing.map((it) => it.id.toLowerCase()))
      const active: TaxonomyItem[] = nextNames.map((name, idx) => {
        const hit = byLower.get(name.toLowerCase())
        if (hit) return { ...hit, name, archived: false }
        const baseId = `${group}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(idx + 1)}`
        let candidate = baseId
        let suffix = 2
        while (usedIds.has(candidate.toLowerCase())) {
          candidate = `${baseId}-${suffix++}`
        }
        usedIds.add(candidate.toLowerCase())
        return {
          id: candidate,
          name,
          color: PASTEL_SWATCHES[idx % PASTEL_SWATCHES.length]!,
          archived: false,
        }
      })
      const activeIds = new Set(active.map((it) => it.id.toLowerCase()))
      const archived = existing.filter((it) => it.archived && !activeIds.has(it.id.toLowerCase()))
      return [...active, ...archived]
    })
  }

  const handleMerge = (group: TaxonomyGroup, sourceId: string) => {
    const targetId = mergeTarget[sourceId]
    if (!targetId || targetId === sourceId) return
    updateGroup(group, (items) => items.filter((it) => it.id !== sourceId))
    setMergeTarget((prev) => {
      const next = { ...prev }
      delete next[sourceId]
      return next
    })
    setNotice('Merged into target item. Click Save taxonomy to apply.')
  }

  const parseEmailAddresses = (raw: string): string[] =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  const handleSave = async () => {
    if (loadError) return
    setBusy(true)
    setNotice(null)
    setError(null)
    const normalizedProfiles = (config.recipient_profiles ?? []).map((p) => {
      if (Object.prototype.hasOwnProperty.call(rawAddressDrafts, p.id)) {
        return { ...p, email_addresses: parseEmailAddresses(rawAddressDrafts[p.id] ?? '') }
      }
      return p
    })
    const payload: TaxonomyConfig = {
      ...config,
      recipient_profiles: normalizedProfiles,
    }
    try {
      const saved = await saveTaxonomySettings(payload)
      setConfig(saved)
      setRawAddressDrafts({})
      notifyWrite()
      setNotice('Saved Workspaces, Labels & Tags.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save taxonomy settings.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.card} aria-labelledby="settings-taxonomy" data-testid="settings-taxonomy-card">
      <h2 id="settings-taxonomy" className={css.cardTitle}>
        Workspaces, Labels &amp; Tags
      </h2>
      <p className={css.cardLead}>
        Single source of truth for your workspaces, NB labels, and tags. Type a word and press Enter or comma (,) to add, or rename, recolor, merge, and archive below.
      </p>

      {loadError ? (
        <div role="alert" style={{ marginBottom: 10 }}>
          <p className={css.meta} style={{ color: 'var(--danger)', margin: '0 0 6px' }}>
            Could not load saved taxonomy ({loadError}). Saving is paused to protect your existing settings.
          </p>
          <button type="button" className={css.button} onClick={() => setLoadAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}
      {notice ? <p role="status" className={css.meta} style={{ color: '#1F7A55' }}>{notice}</p> : null}
      {error ? <p role="alert" className={css.meta} style={{ color: 'var(--danger)' }}>{error}</p> : null}

      {(['workspaces', 'tags', 'nb_labels'] as const).map((group) => {
        const items = config[group]
        const activeItems = items.filter((it) => !it.archived)
        return (
          <div key={group} style={{ marginTop: 14 }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 13.5, fontWeight: 600 }}>{GROUP_LABELS[group].title}</h3>
            <TagChipInput
              values={activeItems.map((it) => it.name)}
              onChange={(names) => handleChipChange(group, names)}
              placeholder={GROUP_LABELS[group].placeholder}
              ariaLabel={GROUP_LABELS[group].title}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {items.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 9,
                    border: '1px solid #DCE5F2',
                    background: item.archived ? '#F8FAFD' : '#FFFFFF',
                    opacity: item.archived ? 0.65 : 1,
                  }}
                >
                  <input
                    type="text"
                    value={item.name}
                    aria-label={`Rename ${item.name}`}
                    onChange={(e) => {
                      const nextName = e.target.value
                      updateGroup(group, (list) =>
                        list.map((it) => (it.id === item.id ? { ...it, name: nextName } : it)),
                      )
                    }}
                    style={{ flex: '1 1 120px', minWidth: 100, padding: '4px 8px', borderRadius: 7, border: '1px solid #DCE5F2', fontSize: 13 }}
                  />
                  <div style={{ display: 'flex', gap: 4 }} role="group" aria-label={`Color for ${item.name}`}>
                    {PASTEL_SWATCHES.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        aria-label={`Set ${item.name} color ${swatch}`}
                        onClick={() =>
                          updateGroup(group, (list) =>
                            list.map((it) => (it.id === item.id ? { ...it, color: swatch } : it)),
                          )
                        }
                        style={{
                          width: 20,
                          height: 20,
                          borderRadius: 999,
                          background: swatch,
                          border: item.color.toUpperCase() === swatch ? '2px solid #1E63E9' : '1px solid #DCE5F2',
                          cursor: 'pointer',
                        }}
                      />
                    ))}
                  </div>
                  {activeItems.length > 1 && !item.archived ? (
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                      <select
                        aria-label={`Merge ${item.name} into`}
                        value={mergeTarget[item.id] ?? ''}
                        onChange={(e) => setMergeTarget((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        style={{ fontSize: 12, padding: '3px 6px', borderRadius: 7, border: '1px solid #DCE5F2' }}
                      >
                        <option value="">Merge into…</option>
                        {activeItems
                          .filter((other) => other.id !== item.id)
                          .map((other) => (
                            <option key={other.id} value={other.id}>{other.name}</option>
                          ))}
                      </select>
                      {mergeTarget[item.id] ? (
                        <button
                          type="button"
                          className={css.button}
                          onClick={() => handleMerge(group, item.id)}
                        >
                          Merge
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className={css.button}
                    onClick={() =>
                      updateGroup(group, (list) =>
                        list.map((it) => (it.id === item.id ? { ...it, archived: !it.archived } : it)),
                      )
                    }
                  >
                    {item.archived ? 'Restore' : 'Archive'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )
      })}

      {/* R3-21 (D18): Recipient Profiles for multi-person / +alias routing & anonymous AI aliasing */}
      <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid #DCE5F2' }} data-testid="recipient-profiles-section">
        <div className={css.rowBetween} style={{ marginBottom: 6 }}>
          <h3 style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>Recipient Profiles</h3>
          <button
            type="button"
            className={css.button}
            data-testid="add-recipient-profile-btn"
            onClick={() => {
              const existing = config.recipient_profiles ?? []
              const idx = existing.length + 1
              const letter = String.fromCharCode(64 + ((idx - 1) % 26) + 1)
              const nextProfile: RecipientProfile = {
                id: `rp-${Date.now()}-${idx}`,
                email_addresses: [],
                display_label: '',
                ai_alias: `MEMBER_${letter}`,
                ai_role: '',
                default_workspace: '',
                filing_subfolder: '',
              }
              setConfig((prev) => ({
                ...prev,
                recipient_profiles: [...(prev.recipient_profiles ?? []), nextProfile],
              }))
              setNotice(null)
              setError(null)
            }}
          >
            + Add Recipient Profile
          </button>
        </div>
        <p className={css.meta} style={{ margin: '0 0 10px', fontSize: 12 }}>
          Map incoming recipient email addresses or +aliases to an automatic NB Label, anonymous AI alias (e.g. MEMBER_A), and optional default workspace or filing subfolder.
        </p>

        {(config.recipient_profiles ?? []).length === 0 ? (
          <p className={css.meta} style={{ fontSize: 12 }}>No recipient profiles configured yet.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {(config.recipient_profiles ?? []).map((profile, idx) => {
              const updateProfile = (patch: Partial<RecipientProfile>) => {
                setConfig((prev) => ({
                  ...prev,
                  recipient_profiles: (prev.recipient_profiles ?? []).map((p) =>
                    p.id === profile.id ? { ...p, ...patch } : p,
                  ),
                }))
                setNotice(null)
                setError(null)
              }
              const addrDraftValue = Object.prototype.hasOwnProperty.call(rawAddressDrafts, profile.id)
                ? rawAddressDrafts[profile.id]!
                : (profile.email_addresses ?? []).join(', ')
              return (
                <div
                  key={profile.id}
                  data-testid={`recipient-profile-row-${idx}`}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                    gap: 8,
                    padding: 10,
                    borderRadius: 10,
                    border: '1px solid #DCE5F2',
                    background: '#FAFBFD',
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Email addresses / +aliases</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} email addresses`}
                      placeholder="e.g. member+school@example.test"
                      value={addrDraftValue}
                      onChange={(e) => {
                        setRawAddressDrafts((prev) => ({ ...prev, [profile.id]: e.target.value }))
                        setNotice(null)
                        setError(null)
                      }}
                      onBlur={(e) => {
                        const parsed = parseEmailAddresses(e.target.value)
                        updateProfile({ email_addresses: parsed })
                        setRawAddressDrafts((prev) => {
                          const next = { ...prev }
                          delete next[profile.id]
                          return next
                        })
                      }}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Display label (auto-NB Label)</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} display label`}
                      placeholder="e.g. Alex"
                      value={profile.display_label}
                      onChange={(e) => updateProfile({ display_label: e.target.value })}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Anonymous AI alias</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} anonymous AI alias`}
                      placeholder="e.g. MEMBER_A"
                      value={profile.ai_alias}
                      onChange={(e) => updateProfile({ ai_alias: e.target.value })}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Generic AI role</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} generic AI role`}
                      placeholder="e.g. Family student"
                      value={profile.ai_role}
                      onChange={(e) => updateProfile({ ai_role: e.target.value })}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Default workspace (optional)</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} default workspace`}
                      placeholder="e.g. Education"
                      value={profile.default_workspace ?? ''}
                      onChange={(e) => updateProfile({ default_workspace: e.target.value })}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                    <span>Filing subfolder (optional)</span>
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Profile ${idx + 1} filing subfolder`}
                      placeholder="e.g. Education/MemberA"
                      value={profile.filing_subfolder ?? ''}
                      onChange={(e) => updateProfile({ filing_subfolder: e.target.value })}
                    />
                  </label>
                  <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                    <button
                      type="button"
                      className={css.ghostButton}
                      data-testid={`remove-recipient-profile-${idx}`}
                      onClick={() => {
                        setConfig((prev) => ({
                          ...prev,
                          recipient_profiles: (prev.recipient_profiles ?? []).filter((p) => p.id !== profile.id),
                        }))
                        setRawAddressDrafts((prev) => {
                          const next = { ...prev }
                          delete next[profile.id]
                          return next
                        })
                        setNotice(null)
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div style={{ marginTop: 14 }}>
        <button
          type="button"
          className={css.button}
          disabled={busy || Boolean(loadError)}
          data-testid="save-taxonomy-btn"
          onClick={() => void handleSave()}
        >
          {busy ? 'Saving…' : 'Save taxonomy'}
        </button>
      </div>
    </section>
  )
}
