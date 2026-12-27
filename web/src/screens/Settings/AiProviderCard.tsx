// Staging QA (#10) & R22/R26: Multi-provider OpenAI-compatible AI configuration
// (up to 5 saved providers + optional fast paraphraser slot).
// Sealed API keys are never echoed back by the server; UI only displays has_api_key status.
import { useCallback, useEffect, useState } from 'react'
import {
  activateSavedAiProvider,
  deleteSavedAiProvider,
  fetchAiProviderSettings,
  fetchAiProvidersList,
  saveAiProviderSettings,
  saveSavedAiProvider,
  testAiProviderSettings,
  testSavedAiProviderById,
  type AiProviderConfigPublic,
  type AiProviderPreset,
  type AiProviderTestResult,
  type SavedAiProviderPublic,
} from '../../api/settings'
import css from './Settings.module.css'

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
const LOCAL_DEFAULT_BASE_URL = 'http://localhost:11434/v1'

export function AiProviderCard() {
  const [savedConfig, setSavedConfig] = useState<AiProviderConfigPublic | null>(null)
  const [preset, setPreset] = useState<AiProviderPreset>('openrouter')
  const [baseUrl, setBaseUrl] = useState(OPENROUTER_BASE_URL)
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [hasApiKey, setHasApiKey] = useState(false)

  // R22 / R26: Up to 5 saved providers + optional paraphraser slot
  const [providers, setProviders] = useState<SavedAiProviderPublic[]>([])
  const [maxProviders, setMaxProviders] = useState(5)
  const [showAddForm, setShowAddForm] = useState(false)
  const [newNickname, setNewNickname] = useState('')
  const [newPreset, setNewPreset] = useState<AiProviderPreset>('openrouter')
  const [newBaseUrl, setNewBaseUrl] = useState(OPENROUTER_BASE_URL)
  const [newModel, setNewModel] = useState('')
  const [newApiKey, setNewApiKey] = useState('')
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null)

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<AiProviderTestResult | null>(null)

  const applyConfig = useCallback((cfg: AiProviderConfigPublic) => {
    setSavedConfig(cfg)
    setPreset(cfg.preset)
    setBaseUrl(cfg.base_url || OPENROUTER_BASE_URL)
    setModel(cfg.model)
    setHasApiKey(cfg.has_api_key)
  }, [])

  const applyProvidersList = useCallback(
    (res: { providers: SavedAiProviderPublic[]; max_providers?: number }) => {
      const nextList = res.providers ?? []
      setProviders(nextList)
      if (typeof res.max_providers === 'number') setMaxProviders(res.max_providers)
      const active = nextList.find((p) => p.is_active)
      // CR #5066709967: Clear unsaved API key whenever active provider changes so a typed key for A is never sent to B.
      setApiKey('')
      if (active) {
        applyConfig({
          preset: active.preset,
          base_url: active.base_url,
          model: active.model,
          has_api_key: active.has_api_key,
        })
      } else if (nextList.length === 0) {
        applyConfig({
          preset: 'openrouter',
          base_url: OPENROUTER_BASE_URL,
          model: '',
          has_api_key: false,
        })
      }
    },
    [applyConfig],
  )

  const reloadConfig = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const cfg = await fetchAiProviderSettings()
      if (cfg && (cfg.preset === 'openrouter' || cfg.preset === 'openai_compatible')) {
        applyConfig(cfg)
      }
      try {
        const list = await fetchAiProvidersList()
        if (list && Array.isArray(list.providers)) {
          setProviders(list.providers)
          if (typeof list.max_providers === 'number') setMaxProviders(list.max_providers)
        }
      } catch {
        // Multi-provider list is optional in legacy/stand-in test harnesses
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load AI provider settings.')
    } finally {
      setLoading(false)
    }
  }, [applyConfig])

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError(null)
    void fetchAiProviderSettings()
      .then((cfg) => {
        if (!active) return
        if (cfg && (cfg.preset === 'openrouter' || cfg.preset === 'openai_compatible')) {
          applyConfig(cfg)
        }
        return fetchAiProvidersList().catch(() => null)
      })
      .then((list) => {
        if (!active || !list || !Array.isArray(list.providers)) return
        setProviders(list.providers)
        if (typeof list.max_providers === 'number') setMaxProviders(list.max_providers)
      })
      .catch((err) => {
        if (!active) return
        setLoadError(err instanceof Error ? err.message : 'Could not load AI provider settings.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [applyConfig])

  function handlePresetChange(nextPreset: AiProviderPreset) {
    setPreset(nextPreset)
    setError(null)
    setStatusMsg(null)
    setTestResult(null)
    if (nextPreset === 'openrouter' && (!baseUrl.trim() || baseUrl === LOCAL_DEFAULT_BASE_URL)) {
      setBaseUrl(OPENROUTER_BASE_URL)
    } else if (nextPreset === 'openai_compatible' && baseUrl === OPENROUTER_BASE_URL) {
      setBaseUrl(LOCAL_DEFAULT_BASE_URL)
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setStatusMsg(null)
    setTestResult(null)
    if (!model.trim()) {
      setError('Enter a model name before saving.')
      return
    }
    setSaving(true)
    try {
      const saved = await saveAiProviderSettings({
        preset,
        base_url: baseUrl.trim(),
        model: model.trim(),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      })
      applyConfig(saved)
      setApiKey('')
      const list = await fetchAiProvidersList().catch(() => null)
      if (list && Array.isArray(list.providers)) {
        setProviders(list.providers)
      }
      setStatusMsg('AI provider settings saved.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save AI provider settings.')
    } finally {
      setSaving(false)
    }
  }

  async function handleClearKey() {
    setError(null)
    setStatusMsg(null)
    const targetPreset = savedConfig?.preset ?? preset
    const targetBaseUrl = savedConfig?.base_url ?? (baseUrl.trim() || OPENROUTER_BASE_URL)
    const targetModel = savedConfig?.model || model.trim()
    if (!targetModel) {
      setError('Enter a model name before removing the saved key.')
      return
    }
    setSaving(true)
    try {
      const saved = await saveAiProviderSettings({
        preset: targetPreset,
        base_url: targetBaseUrl,
        model: targetModel,
        clear_api_key: true,
      })
      applyConfig(saved)
      setApiKey('')
      const list = await fetchAiProvidersList().catch(() => null)
      if (list && Array.isArray(list.providers)) {
        setProviders(list.providers)
      }
      setStatusMsg('Saved API key removed.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the saved API key.')
    } finally {
      setSaving(false)
    }
  }

  async function handleTestConnection() {
    setError(null)
    setStatusMsg(null)
    setTestResult(null)
    setTesting(true)
    try {
      const result = await testAiProviderSettings({
        preset,
        base_url: baseUrl.trim(),
        model: model.trim(),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      })
      setTestResult(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection test failed.')
    } finally {
      setTesting(false)
    }
  }

  async function handleAddProvider(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setStatusMsg(null)
    setTestResult(null)
    if (!newNickname.trim() || !newModel.trim()) {
      setError('Enter a nickname and model name before adding a provider.')
      return
    }
    setSaving(true)
    try {
      const res = await saveSavedAiProvider({
        nickname: newNickname.trim(),
        preset: newPreset,
        base_url: newBaseUrl.trim(),
        model: newModel.trim(),
        ...(newApiKey.trim() ? { api_key: newApiKey.trim() } : {}),
        set_active: providers.length === 0,
      })
      applyProvidersList(res)
      setNewNickname('')
      setNewModel('')
      setNewApiKey('')
      setShowAddForm(false)
      setStatusMsg('Provider added.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add AI provider.')
    } finally {
      setSaving(false)
    }
  }

  async function handleActivateProvider(id: string, role: 'primary' | 'paraphraser') {
    setError(null)
    setStatusMsg(null)
    setBusyProviderId(id)
    try {
      const res = await activateSavedAiProvider(id, role)
      applyProvidersList(res)
      setStatusMsg(role === 'paraphraser' ? 'Fast paraphraser model updated.' : 'Active AI provider switched.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update provider role.')
    } finally {
      setBusyProviderId(null)
    }
  }

  async function handleTestSavedProvider(id: string) {
    setError(null)
    setStatusMsg(null)
    setTestResult(null)
    setBusyProviderId(id)
    try {
      const res = await testSavedAiProviderById(id)
      setTestResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Provider test failed.')
    } finally {
      setBusyProviderId(null)
    }
  }

  async function handleDeleteSavedProvider(id: string) {
    setError(null)
    setStatusMsg(null)
    setBusyProviderId(id)
    try {
      const res = await deleteSavedAiProvider(id)
      applyProvidersList(res)
      setStatusMsg('Provider deleted.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete provider.')
    } finally {
      setBusyProviderId(null)
    }
  }

  return (
    <section className={css.card} aria-labelledby="settings-ai-provider">
      <div className={css.rowBetween}>
        <h2 id="settings-ai-provider" className={css.cardTitle}>
          AI provider
        </h2>
        <span className={`${css.badge} ${hasApiKey ? css.badgeOk : css.badgeMuted}`}>
          {hasApiKey ? 'Key sealed' : 'No key saved'}
        </span>
      </div>
      <p className={css.cardLead}>
        Connect OpenRouter or any local/cloud OpenAI-compatible endpoint (Ollama, LM Studio, vLLM). Save up to {maxProviders} providers and optionally designate a fast paraphraser model. API keys are sealed with AES-256-GCM and never shown again.
      </p>

      {loading ? (
        <p className={css.meta}>Loading…</p>
      ) : loadError ? (
        <div className={css.confirmBar}>
          <p role="alert" className={css.error} style={{ margin: 0, flex: 1 }}>
            {loadError}
          </p>
          <button
            type="button"
            className={css.button}
            onClick={() => void reloadConfig()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          <form className={css.formStack} onSubmit={(e) => void handleSave(e)}>
            <div className={css.field}>
              <label htmlFor="ai-provider-preset" className={css.fieldLabel}>
                Provider preset
              </label>
              <select
                id="ai-provider-preset"
                className={css.input}
                value={preset}
                disabled={saving || testing}
                onChange={(e) => handlePresetChange(e.target.value as AiProviderPreset)}
              >
                <option value="openrouter">OpenRouter</option>
                <option value="openai_compatible">OpenAI-Compatible (Local / Cloud)</option>
              </select>
            </div>

            {preset === 'openai_compatible' ? (
              <p className={css.meta} style={{ margin: 0 }}>
                Your OpenAI-compatible Base URL, Model, and sealed API key are stored and verified here, ready for runtime dispatch once configured.
              </p>
            ) : null}

            <div className={css.field}>
              <label htmlFor="ai-provider-base-url" className={css.fieldLabel}>
                Base URL
              </label>
              <input
                id="ai-provider-base-url"
                type="url"
                className={css.input}
                placeholder={preset === 'openrouter' ? OPENROUTER_BASE_URL : LOCAL_DEFAULT_BASE_URL}
                value={baseUrl}
                disabled={saving || testing}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>

            <div className={css.field}>
              <label htmlFor="ai-provider-model" className={css.fieldLabel}>
                Model name
              </label>
              <input
                id="ai-provider-model"
                type="text"
                className={css.input}
                placeholder={preset === 'openrouter' ? 'openai/gpt-4o-mini' : 'llama3.2:latest'}
                value={model}
                disabled={saving || testing}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>

            <div className={css.field}>
              <label htmlFor="ai-provider-api-key" className={css.fieldLabel}>
                API key {hasApiKey ? '(sealed on server)' : '(optional for local endpoints)'}
              </label>
              <input
                id="ai-provider-api-key"
                type="password"
                autoComplete="off"
                className={css.input}
                placeholder={hasApiKey ? 'Saved (sealed) — enter a new key to replace' : 'Paste API key'}
                value={apiKey}
                disabled={saving || testing}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>

            <div className={css.formActions}>
              <button
                type="submit"
                className={`${css.button} ${css.primaryButton}`}
                disabled={saving || testing}
              >
                {saving ? 'Saving…' : 'Save provider'}
              </button>
              <button
                type="button"
                className={css.button}
                disabled={saving || testing}
                onClick={() => void handleTestConnection()}
              >
                {testing ? 'Testing…' : 'Test connection'}
              </button>
              {hasApiKey ? (
                <button
                  type="button"
                  className={css.ghostButton}
                  disabled={saving || testing}
                  onClick={() => void handleClearKey()}
                >
                  Remove key
                </button>
              ) : null}
            </div>
          </form>

          {/* R22 & R26: Saved providers (up to 5) + Paraphraser slot */}
          <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid #DCE5F2' }} data-testid="saved-ai-providers">
            <div className={css.rowBetween} style={{ marginBottom: 8 }}>
              <strong style={{ fontSize: 13 }}>
                Saved providers ({providers.length} / {maxProviders})
              </strong>
              <button
                type="button"
                className={css.button}
                data-testid="add-ai-provider-btn"
                disabled={saving || busyProviderId !== null || providers.length >= maxProviders}
                onClick={() => setShowAddForm((v) => !v)}
              >
                {showAddForm ? 'Cancel' : '+ Add Provider'}
              </button>
            </div>

            {providers.length > 0 ? (
              <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0', display: 'grid', gap: 8 }}>
                {providers.map((p) => {
                  const busy = busyProviderId !== null || saving
                  return (
                    <li
                      key={p.id}
                      data-testid={`saved-provider-${p.id}`}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '10px 12px',
                        border: '1px solid #DCE5F2',
                        borderRadius: 10,
                        background: p.is_active ? '#F5F9FF' : '#FFFFFF',
                      }}
                    >
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', flex: 1, minWidth: 180 }}>
                        <input
                          type="radio"
                          name="active-ai-provider"
                          checked={p.is_active}
                          disabled={busy}
                          onChange={() => void handleActivateProvider(p.id, 'primary')}
                        />
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>
                            {p.nickname}
                            {p.is_active ? (
                              <span className={`${css.badge} ${css.badgeOk}`} style={{ marginLeft: 6 }}>
                                Active
                              </span>
                            ) : null}
                            {p.is_paraphraser ? (
                              <span className={`${css.badge} ${css.badgeMuted}`} style={{ marginLeft: 6 }}>
                                Paraphraser
                              </span>
                            ) : null}
                          </div>
                          <div className={css.meta} style={{ fontSize: 12 }}>
                            {p.model} · {p.base_url} {p.has_api_key ? '· Key sealed' : ''}
                          </div>
                        </div>
                      </label>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className={css.ghostButton}
                          disabled={busy}
                          onClick={() => void handleActivateProvider(p.id, 'paraphraser')}
                        >
                          {p.is_paraphraser ? 'Paraphraser (active)' : 'Use as Paraphraser'}
                        </button>
                        <button
                          type="button"
                          className={css.button}
                          disabled={busy}
                          onClick={() => void handleTestSavedProvider(p.id)}
                        >
                          Test
                        </button>
                        <button
                          type="button"
                          className={css.ghostButton}
                          disabled={busy}
                          onClick={() => void handleDeleteSavedProvider(p.id)}
                        >
                          Delete
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className={css.meta} style={{ margin: '4px 0 8px' }}>
                No saved provider profiles yet. Add up to {maxProviders} OpenAI-compatible profiles to switch quickly.
              </p>
            )}

            {showAddForm ? (
              <form
                className={css.formStack}
                data-testid="add-ai-provider-form"
                style={{ marginTop: 10, padding: 12, border: '1px solid #DCE5F2', borderRadius: 10, background: '#FAFBFD' }}
                onSubmit={(e) => void handleAddProvider(e)}
              >
                <div className={css.field}>
                  <label htmlFor="new-provider-nickname" className={css.fieldLabel}>
                    Nickname
                  </label>
                  <input
                    id="new-provider-nickname"
                    type="text"
                    className={css.input}
                    placeholder="e.g. Fast Local Llama or OpenRouter Mini"
                    value={newNickname}
                    onChange={(e) => setNewNickname(e.target.value)}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="new-provider-preset" className={css.fieldLabel}>
                    Preset
                  </label>
                  <select
                    id="new-provider-preset"
                    className={css.input}
                    value={newPreset}
                    onChange={(e) => {
                      const next = e.target.value as AiProviderPreset
                      setNewPreset(next)
                      setNewBaseUrl(next === 'openrouter' ? OPENROUTER_BASE_URL : LOCAL_DEFAULT_BASE_URL)
                    }}
                  >
                    <option value="openrouter">OpenRouter</option>
                    <option value="openai_compatible">OpenAI-Compatible (Local / Cloud)</option>
                  </select>
                </div>
                <div className={css.field}>
                  <label htmlFor="new-provider-url" className={css.fieldLabel}>
                    Base URL
                  </label>
                  <input
                    id="new-provider-url"
                    type="url"
                    className={css.input}
                    value={newBaseUrl}
                    onChange={(e) => setNewBaseUrl(e.target.value)}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="new-provider-model" className={css.fieldLabel}>
                    Model
                  </label>
                  <input
                    id="new-provider-model"
                    type="text"
                    className={css.input}
                    placeholder="openai/gpt-4o-mini"
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="new-provider-key" className={css.fieldLabel}>
                    API key (sealed on server)
                  </label>
                  <input
                    id="new-provider-key"
                    type="password"
                    autoComplete="off"
                    className={css.input}
                    placeholder="Optional for local endpoints"
                    value={newApiKey}
                    onChange={(e) => setNewApiKey(e.target.value)}
                  />
                </div>
                <div className={css.formActions}>
                  <button type="submit" className={`${css.button} ${css.primaryButton}`} disabled={saving}>
                    {saving ? 'Saving…' : 'Save new provider'}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </>
      )}

      {statusMsg ? (
        <p role="status" className={css.successNote}>
          {statusMsg}
        </p>
      ) : null}
      {testResult ? (
        <p
          role={testResult.ok ? 'status' : 'alert'}
          className={testResult.ok ? css.successNote : css.error}
        >
          {testResult.message} ({testResult.latency_ms} ms)
        </p>
      ) : null}
      {error ? (
        <p role="alert" className={css.error}>
          {error}
        </p>
      ) : null}
    </section>
  )
}
