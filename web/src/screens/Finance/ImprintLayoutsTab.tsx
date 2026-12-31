// W2-D3 (PR W2-5): Sub-Tab 4 — Learned Layouts (Imprint).
// Wired to PR W2-4 (`GET /api/v1/finance/imprint/recipes`, `POST /api/v1/finance/imprint/recipes/:id/demote`).
// Human-readable names only (Rule 4 — zero raw hashes or UUIDs in UI).
import { useEffect, useRef, useState } from 'react'
import {
  demoteImprintRecipe,
  FinanceApiError,
  humanizeImprintRecipeName,
  humanizeOverrideReason,
  type StoredImprintRecipe,
} from '../../api/finance'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { Icon } from '../../app/icons'
import { formatLocalTime } from '../../ui/formatTime'
import css from './Finance.module.css'

export interface ImprintLayoutsTabProps {
  recipes: readonly StoredImprintRecipe[]
  loading: boolean
  unavailable: boolean
  onRefresh: () => void
  onRecipeUpdated: (updated: StoredImprintRecipe) => void
  fetchImpl?: typeof globalThis.fetch
}

const DRIFT_TRIGGER = 2

export function ImprintLayoutsTab({
  recipes,
  loading,
  unavailable,
  onRefresh,
  onRecipeUpdated,
  fetchImpl,
}: ImprintLayoutsTabProps) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const authEpochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const onAuthWipe = () => {
      authEpochRef.current += 1
      setBusyId(null)
      setNotice(null)
      setError(null)
    }
    window.addEventListener('nambox:logout', onAuthWipe)
    window.addEventListener('nambox:unauthorized', onAuthWipe)
    window.addEventListener(CF_REAUTH_EVENT, onAuthWipe)
    return () => {
      window.removeEventListener('nambox:logout', onAuthWipe)
      window.removeEventListener('nambox:unauthorized', onAuthWipe)
      window.removeEventListener(CF_REAUTH_EVENT, onAuthWipe)
    }
  }, [])

  const handleDemote = async (recipe: StoredImprintRecipe) => {
    if (busyId) return
    const epoch = authEpochRef.current
    setBusyId(recipe.id)
    setError(null)
    setNotice(null)
    try {
      const updated = await demoteImprintRecipe(
        recipe.id,
        'Reset by owner from Finance tab',
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current || authEpochRef.current !== epoch) return
      onRecipeUpdated(updated)
      setNotice(`Demoted "${humanizeImprintRecipeName(updated)}" — future PDFs from this vendor will require review before re-learning.`)
    } catch (err) {
      if (!mountedRef.current || authEpochRef.current !== epoch) return
      if (err instanceof FinanceApiError && err.isUnavailable) {
        setError('Imprint recipe service is not configured on this server.')
      } else {
        setError(err instanceof Error ? err.message : 'Could not reset layout recipe.')
      }
    } finally {
      if (mountedRef.current && authEpochRef.current === epoch) {
        setBusyId(null)
      }
    }
  }

  return (
    <div className={css.card} data-testid="finance-imprint-tab">
      <div className={css.headerMeta} style={{ marginBottom: 12 }}>
        <div>
          <h2 className={css.docTitle}>Learned PDF Layouts (Imprint)</h2>
          <div className={css.metaRow}>
            <span>Pure TypeScript declarative JSON recipes compiled once after strict arithmetic linker + C3 privacy verification.</span>
          </div>
        </div>
        <button
          type="button"
          className={css.secondaryBtn}
          data-testid="imprint-refresh-btn"
          disabled={loading}
          onClick={onRefresh}
        >
          <Icon name="refresh" size={13} />
          <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
        </button>
      </div>

      {notice ? (
        <div role="status" className={css.notice} style={{ marginBottom: 12 }} data-testid="imprint-notice">
          <span>{notice}</span>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className={css.errorBanner} style={{ marginBottom: 12 }} data-testid="imprint-error">
          <span>{error}</span>
        </div>
      ) : null}

      {unavailable ? (
        <div className={css.emptyState} data-testid="imprint-unavailable">
          Imprint learned layouts are not configured on this server yet.
        </div>
      ) : loading && recipes.length === 0 ? (
        <div className={css.emptyState}>Loading learned layouts…</div>
      ) : recipes.length === 0 ? (
        <div className={css.emptyState} data-testid="imprint-empty">
          No learned PDF layout recipes yet. When you approve a compiled vendor PDF layout, it will appear here with its back-test and drift status.
        </div>
      ) : (
        <div className={css.recipeList} role="list" aria-label="Learned Imprint layouts">
          {recipes.map((recipe) => {
            const displayName = humanizeImprintRecipeName(recipe)
            const isDemoted = recipe.status === 'demoted'
            const driftCount = recipe.consecutive_overrides
            return (
              <div
                key={recipe.id}
                role="listitem"
                className={css.recipeCard}
                data-testid={`imprint-recipe-${recipe.id}`}
              >
                <div className={css.recipeMain}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className={css.recipeName}>{displayName}</span>
                    <span
                      className={`${css.statusPill} ${isDemoted ? css.statusDemoted : css.statusActive}`}
                      data-testid={`imprint-status-${recipe.id}`}
                    >
                      <Icon name={isDemoted ? 'alert' : 'checkCircle'} size={12} />
                      <span>{isDemoted ? 'Demoted' : 'Active · Linker verified'}</span>
                    </span>
                  </div>
                  <div className={css.metaRow}>
                    <span>Vendor: {recipe.vendor_name}</span>
                    <span>·</span>
                    <span>
                      Drift count: {driftCount} / {DRIFT_TRIGGER}
                    </span>
                    <span>·</span>
                    <span>Updated {formatLocalTime(recipe.updated_at)}</span>
                    {recipe.last_override_reason ? (
                      <>
                        <span>·</span>
                        <span>Last note: {humanizeOverrideReason(recipe.last_override_reason)}</span>
                      </>
                    ) : null}
                  </div>
                </div>

                <button
                  type="button"
                  className={css.dangerBtn}
                  data-testid={`imprint-demote-btn-${recipe.id}`}
                  disabled={isDemoted || busyId === recipe.id}
                  onClick={() => void handleDemote(recipe)}
                >
                  <Icon name="refresh" size={13} />
                  <span>{isDemoted ? 'Demoted' : busyId === recipe.id ? 'Resetting…' : 'Reset / Demote'}</span>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
