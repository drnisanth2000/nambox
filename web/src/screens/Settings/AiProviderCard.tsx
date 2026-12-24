// Staging QA (#10): OpenAI-compatible AI Provider configuration (OpenRouter + Local/Cloud endpoints).
// Sealed API key is never echoed back by the server; UI only displays has_api_key status.
import { useCallback, useEffect, useState } from 'react'
import {
  fetchAiProviderSettings,
  saveAiProviderSettings,
  testAiProviderSettings,
  type AiProviderConfigPublic,
  type AiProviderPreset,
  type AiProviderTestResult,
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

  const reloadConfig = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const cfg = await fetchAiProviderSettings()
      if (cfg && (cfg.preset === 'openrouter' || cfg.preset === 'openai_compatible')) {
        applyConfig(cfg)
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
        Connect OpenRouter or any local/cloud OpenAI-compatible endpoint (Ollama, LM Studio, vLLM). API keys are sealed with AES-256-GCM and never shown again.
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
