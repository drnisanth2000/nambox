// V2-28a: Compact Quick-Pop Snippets overlay (`Cmd+Shift+S` / `Ctrl+Shift+S`).
// Accessible from anywhere in NamBox (Esc to close) with 1-click copy-card and copy-line,
// deterministic wipe on logout/401/CF re-auth, focus restoration, and Tab focus trapping.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { listAllSnippets, type SnippetItem } from '../../api/snippets'
import { Icon } from '../../app/icons'
import { navigate } from '../../app/router'
import { useSnippetClipboard } from './useSnippetClipboard'
import css from './Snippets.module.css'

export interface SnippetsQuickPopProps {
  open: boolean
  activeWorkspace?: string | null
  fetchImpl?: typeof globalThis.fetch
  onClose: () => void
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function SnippetsQuickPop({
  open,
  activeWorkspace = null,
  fetchImpl,
  onClose,
}: SnippetsQuickPopProps) {
  const [items, setItems] = useState<SnippetItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const clipboard = useSnippetClipboard(true)

  // Wipe local snippet state immediately on logout, 401, or CF Access re-auth expiry (`V2-25`).
  useEffect(() => {
    const wipeState = () => {
      setItems([])
      setQuery('')
      setError(null)
    }
    window.addEventListener('nambox:unauthorized', wipeState)
    window.addEventListener('nambox:logout', wipeState)
    window.addEventListener(CF_REAUTH_EVENT, wipeState)
    return () => {
      window.removeEventListener('nambox:unauthorized', wipeState)
      window.removeEventListener('nambox:logout', wipeState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeState)
    }
  }, [])

  // Restore previously focused element when Quick-Pop closes.
  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    } else if (previousFocusRef.current) {
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (typeof prev.focus === 'function') {
        prev.focus()
      }
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    listAllSnippets({}, { ...(fetchImpl ? { fetchImpl } : {}) })
      .then((res) => {
        if (!cancelled) setItems(res.snippets)
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load snippets.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    const focusTimer = setTimeout(() => {
      if (!cancelled) searchRef.current?.focus()
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(focusTimer)
    }
  }, [open, fetchImpl])

  const handleDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return
    const dialog = dialogRef.current
    if (!dialog) return
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.tabIndex !== -1,
    )
    if (focusables.length === 0) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = document.activeElement as HTMLElement | null
    if (e.shiftKey) {
      if (!active || active === first || !dialog.contains(active)) {
        e.preventDefault()
        last.focus()
      }
    } else if (!active || active === last || !dialog.contains(active)) {
      e.preventDefault()
      first.focus()
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const ws = activeWorkspace?.trim().toLowerCase() ?? ''
    const matched = items.filter((item) => {
      if (!q) return true
      const hay = [item.title, item.body, item.workspace ?? '', item.media_ref ?? '', ...item.tags]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
    if (!ws) return matched
    // Surface active workspace snippets first, followed by global and other snippets
    return [...matched].sort((a, b) => {
      const aMatch = (a.workspace ?? '').toLowerCase() === ws ? 0 : (a.workspace ? 2 : 1)
      const bMatch = (b.workspace ?? '').toLowerCase() === ws ? 0 : (b.workspace ? 2 : 1)
      if (aMatch !== bMatch) return aMatch - bMatch
      return a.order_index - b.order_index
    })
  }, [items, query, activeWorkspace])

  if (!open) return null

  return (
    <div
      className={css.quickBackdrop}
      role="presentation"
      data-testid="snippets-quickpop-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Snippets Quick-Pop"
        className={css.quickDialog}
        data-testid="snippets-quickpop"
        onKeyDown={handleDialogKeyDown}
      >
        <div className={css.quickHeader}>
          <h2 className={css.quickTitle}>
            <Icon name="snippet" size={15} />
            <span>Snippets Quick-Pop</span>
          </h2>
          <button
            type="button"
            className={css.iconBtn}
            aria-label="Close snippets quick-pop"
            onClick={onClose}
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className={css.quickBody}>
          <div className={css.searchWrap} style={{ maxWidth: '100%' }}>
            <span className={css.searchIcon}>
              <Icon name="search" size={14} />
            </span>
            <input
              ref={searchRef}
              type="search"
              className={css.searchInput}
              placeholder="Filter snippets or lines…"
              aria-label="Filter quick-pop snippets"
              data-testid="snippets-quickpop-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {clipboard.copiedLabel ? (
            <div
              role={clipboard.copyFailed ? 'alert' : 'status'}
              aria-live="polite"
              className={
                clipboard.copyFailed
                  ? css.errorBanner
                  : `${css.banner} ${clipboard.isSensitive ? css.sensitiveBanner : ''}`
              }
              data-testid="snippets-quickpop-status"
            >
              <span>
                {clipboard.copiedLabel}
                {clipboard.clearCountdownSec !== null
                  ? ` — clearing in ${clipboard.clearCountdownSec}s`
                  : ''}
              </span>
              {clipboard.clearCountdownSec !== null ? (
                <button
                  type="button"
                  className={css.secondaryBtn}
                  onClick={() => void clipboard.clearClipboardNow()}
                >
                  Clear now
                </button>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div role="alert" className={css.errorBanner}>
              <span>{error}</span>
            </div>
          ) : loading ? (
            <p className={css.formHint}>Loading snippets…</p>
          ) : filtered.length === 0 ? (
            <p className={css.formHint}>No snippets found. Open Snippets to create one.</p>
          ) : (
            filtered.map((snippet) => {
              const cardKey = `qp-card:${snippet.id}`
              return (
                <div key={snippet.id} className={css.card} data-testid={`quickpop-card-${snippet.id}`}>
                  <div className={css.cardHeader}>
                    <div className={css.cardTitleGroup}>
                      <h3 className={css.cardTitle}>{snippet.title}</h3>
                    </div>
                    <button
                      type="button"
                      className={css.iconBtn}
                      aria-label={`Copy full snippet ${snippet.title}`}
                      title="Copy full card"
                      data-testid={`quickpop-copy-card-${snippet.id}`}
                      onClick={() =>
                        void clipboard.copyText(snippet.body, {
                          key: cardKey,
                          label: `Copied "${snippet.title}"`,
                          sensitivity: snippet.sensitivity,
                        })
                      }
                    >
                      <Icon name={clipboard.copiedKey === cardKey ? 'check' : 'copy'} size={14} />
                    </button>
                  </div>
                  <div className={css.metaRow}>
                    {snippet.workspace ? <span className={css.pill}>{snippet.workspace}</span> : null}
                    {snippet.sensitivity === 'sensitive' ? (
                      <span className={`${css.pill} ${css.pillSensitive}`}>
                        <Icon name="lock" size={11} />
                        <span>Sensitive</span>
                      </span>
                    ) : null}
                    {snippet.media_ref ? (
                      <span className={`${css.pill} ${css.pillMedia}`}>
                        <Icon name="image" size={11} />
                        <span>{snippet.media_ref}</span>
                      </span>
                    ) : null}
                  </div>
                  <ul className={css.linesList}>
                    {snippet.lines.map((line, idx) => {
                      const lineKey = `qp-line:${snippet.id}:${idx}`
                      return (
                        <li key={idx} className={css.lineRow}>
                          <span className={css.lineText}>{line || ' '}</span>
                          <button
                            type="button"
                            className={css.iconBtn}
                            aria-label={`Copy line ${idx + 1} of ${snippet.title}`}
                            title={`Copy line ${idx + 1}`}
                            data-testid={`quickpop-copy-line-${snippet.id}-${idx}`}
                            onClick={() =>
                              void clipboard.copyText(line, {
                                key: lineKey,
                                label: `Copied line ${idx + 1} of "${snippet.title}"`,
                                sensitivity: snippet.sensitivity,
                              })
                            }
                          >
                            <Icon name={clipboard.copiedKey === lineKey ? 'check' : 'copy'} size={13} />
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )
            })
          )}
        </div>

        <div className={css.quickFooter}>
          <span>Press Esc to close · ⇧⌘S / Ctrl+Shift+S</span>
          <button
            type="button"
            className={css.secondaryBtn}
            onClick={() => {
              onClose()
              navigate('/snippets')
            }}
            data-testid="snippets-quickpop-manage"
          >
            Manage snippets →
          </button>
        </div>
      </div>
    </div>
  )
}
