// V2-28a: Multi-Line Snippets screen (`/snippets`).
// Workspace-scoped, `/` search filter, create/edit/delete, ordinary vs sensitive (30s clipboard
// auto-clear, never vault/PHI), draggable & keyboard-accessible card reordering persisted via
// POST /api/v1/snippets/reorder, top-icon full-card copy, and per-line single-line copy.
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import {
  createSnippet,
  deleteSnippet,
  listAllSnippets,
  reorderSnippets,
  updateSnippet,
  type SnippetItem,
  type SnippetSensitivity,
} from '../../api/snippets'
import type { WorkspaceOption } from '../../api/mailV2'
import { Icon } from '../../app/icons'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { useSnippetClipboard } from './useSnippetClipboard'
import css from './Snippets.module.css'

const FORBIDDEN_SNIPPET_WORKSPACE_RE =
  /(?:^|[^a-z0-9])(patient|patients|clinical|clinic|medical|vault|phi)(?:$|[^a-z0-9])/i

function isAllowedSnippetWorkspace(label: string): boolean {
  const norm = label.normalize('NFKC').replace(/[\u0000-\u001f\u007f\p{Cf}]+/gu, '').trim().toLowerCase()
  return Boolean(norm) && !FORBIDDEN_SNIPPET_WORKSPACE_RE.test(norm)
}

export interface SnippetsProps {
  workspaces?: readonly WorkspaceOption[]
  initialWorkspace?: string | null
  refreshTick?: number
  fetchImpl?: typeof globalThis.fetch
  onMutated?: () => void
}

function makeSnippetIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `snippet-${crypto.randomUUID()}`
  }
  return `snippet-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function Snippets({
  workspaces = [],
  initialWorkspace = null,
  refreshTick = 0,
  fetchImpl,
  onMutated,
}: SnippetsProps) {
  const [items, setItems] = useState<SnippetItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(initialWorkspace ?? '')
  const [searchQuery, setSearchQuery] = useState<string>('')

  // Inline create / edit form state
  const [formOpen, setFormOpen] = useState<boolean>(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState<string>('')
  const [body, setBody] = useState<string>('')
  const [formWorkspace, setFormWorkspace] = useState<string>(initialWorkspace ?? '')
  const [sensitivity, setSensitivity] = useState<SnippetSensitivity>('ordinary')
  const [mediaRef, setMediaRef] = useState<string>('')
  const [tagsInput, setTagsInput] = useState<string>('')
  const [saving, setSaving] = useState<boolean>(false)
  const [formError, setFormError] = useState<string | null>(null)

  // Drag-and-drop state
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const [reordering, setReordering] = useState<boolean>(false)

  const searchRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef<boolean>(true)
  const loadGenRef = useRef<number>(0)
  const authEpochRef = useRef<number>(0)
  const mutationGenRef = useRef<number>(0)
  const reorderGenRef = useRef<number>(0)
  const editorSessionRef = useRef<number>(0)
  const saveGenByIdRef = useRef<Map<string, number>>(new Map())
  const createIdemKeyRef = useRef<string | null>(null)
  const clipboard = useSnippetClipboard(true)

  // Keep workspaceFilter synced when route query param (`initialWorkspace`) changes while mounted.
  useEffect(() => {
    setWorkspaceFilter(initialWorkspace ?? '')
  }, [initialWorkspace])

  useEffect(() => {
    mountedRef.current = true
    const wipeState = () => {
      authEpochRef.current += 1
      loadGenRef.current += 1
      mutationGenRef.current += 1
      reorderGenRef.current += 1
      editorSessionRef.current += 1
      saveGenByIdRef.current.clear()
      createIdemKeyRef.current = null
      setItems([])
      setLoading(false)
      setSearchQuery('')
      setError(null)
      setFormOpen(false)
      setEditingId(null)
      setSaving(false)
      setReordering(false)
      setFormError(null)
    }
    window.addEventListener('nambox:unauthorized', wipeState)
    window.addEventListener('nambox:logout', wipeState)
    window.addEventListener(CF_REAUTH_EVENT, wipeState)
    return () => {
      mountedRef.current = false
      loadGenRef.current += 1
      window.removeEventListener('nambox:unauthorized', wipeState)
      window.removeEventListener('nambox:logout', wipeState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeState)
    }
  }, [])

  // Reset per-intent idempotency key whenever create form inputs change.
  useEffect(() => {
    createIdemKeyRef.current = null
  }, [editingId, title, body, formWorkspace, sensitivity, mediaRef, tagsInput])

  const workspaceChoices = useMemo(() => {
    const seen = new Set<string>()
    const list: string[] = []
    for (const ws of workspaces) {
      const label = ws.label.trim()
      if (label && isAllowedSnippetWorkspace(label) && !seen.has(label.toLowerCase())) {
        seen.add(label.toLowerCase())
        list.push(label)
      }
    }
    for (const item of items) {
      if (item.workspace && isAllowedSnippetWorkspace(item.workspace) && !seen.has(item.workspace.toLowerCase())) {
        seen.add(item.workspace.toLowerCase())
        list.push(item.workspace)
      }
    }
    return list
  }, [workspaces, items])

  const loadSnippets = useCallback(async () => {
    const gen = ++loadGenRef.current
    const epoch = authEpochRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await listAllSnippets({}, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current || epoch !== authEpochRef.current || gen !== loadGenRef.current) return
      setItems(res.snippets)
    } catch (err) {
      if (!mountedRef.current || epoch !== authEpochRef.current || gen !== loadGenRef.current) return
      setError(err instanceof Error ? err.message : 'Could not load snippets.')
    } finally {
      if (mountedRef.current && epoch === authEpochRef.current && gen === loadGenRef.current) {
        setLoading(false)
      }
    }
  }, [fetchImpl])

  useEffect(() => {
    void loadSnippets()
  }, [loadSnippets, refreshTick])

  // `/` keyboard shortcut focuses the search box when not typing in an input/textarea or inside a modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return
      }
      if (
        (typeof target?.closest === 'function' && target.closest('[role="dialog"], [aria-modal="true"]'))
        || document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return
      }
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const visibleItems = useMemo(() => {
    const wsLower = workspaceFilter.trim().toLowerCase()
    const qLower = searchQuery.trim().toLowerCase()
    return items.filter((item) => {
      if (wsLower && (item.workspace ?? '').toLowerCase() !== wsLower) {
        return false
      }
      if (qLower) {
        const haystack = [
          item.title,
          item.body,
          item.workspace ?? '',
          item.media_ref ?? '',
          ...item.tags,
        ]
          .join(' ')
          .toLowerCase()
        return haystack.includes(qLower)
      }
      return true
    })
  }, [items, workspaceFilter, searchQuery])

  const openCreateForm = () => {
    editorSessionRef.current += 1
    createIdemKeyRef.current = null
    setEditingId(null)
    setTitle('')
    setBody('')
    setFormWorkspace(isAllowedSnippetWorkspace(workspaceFilter) ? workspaceFilter : '')
    setSensitivity('ordinary')
    setMediaRef('')
    setTagsInput('')
    setFormError(null)
    setSaving(false)
    setFormOpen(true)
  }

  const openEditForm = (snippet: SnippetItem) => {
    editorSessionRef.current += 1
    createIdemKeyRef.current = null
    setEditingId(snippet.id)
    setTitle(snippet.title)
    setBody(snippet.body)
    setFormWorkspace(snippet.workspace ?? '')
    setSensitivity(snippet.sensitivity)
    setMediaRef(snippet.media_ref ?? '')
    setTagsInput(snippet.tags.join(', '))
    setFormError(null)
    setSaving(false)
    setFormOpen(true)
  }

  const closeForm = () => {
    editorSessionRef.current += 1
    createIdemKeyRef.current = null
    setFormOpen(false)
    setEditingId(null)
    setSaving(false)
    setFormError(null)
  }

  const handleSubmitForm = async (e: FormEvent) => {
    e.preventDefault()
    setFormError(null)
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      setFormError('Enter a snippet title.')
      return
    }
    const normalizedLines = body.replace(/\r\n/g, '\n').split('\n')
    if (normalizedLines.every((l) => l.trim() === '')) {
      setFormError('Enter at least one line of snippet text.')
      return
    }
    const parsedTags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)

    const epoch = authEpochRef.current
    const editorSession = editorSessionRef.current
    const targetEditId = editingId

    setSaving(true)
    try {
      if (targetEditId) {
        const mySaveGen = (saveGenByIdRef.current.get(targetEditId) ?? 0) + 1
        saveGenByIdRef.current.set(targetEditId, mySaveGen)
        const updated = await updateSnippet(
          targetEditId,
          {
            title: cleanTitle,
            body: normalizedLines.join('\n'),
            workspace: formWorkspace.trim() || null,
            sensitivity,
            media_ref: mediaRef.trim() || null,
            tags: parsedTags,
          },
          { ...(fetchImpl ? { fetchImpl } : {}) },
        )
        if (!mountedRef.current || epoch !== authEpochRef.current) return
        if (saveGenByIdRef.current.get(targetEditId) === mySaveGen) {
          loadGenRef.current += 1
          mutationGenRef.current += 1
          setLoading(false)
          setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)))
        }
      } else {
        const idempotencyKey = createIdemKeyRef.current ?? makeSnippetIdempotencyKey()
        createIdemKeyRef.current = idempotencyKey
        const created = await createSnippet(
          {
            title: cleanTitle,
            body: normalizedLines.join('\n'),
            workspace: formWorkspace.trim() || null,
            sensitivity,
            media_ref: mediaRef.trim() || null,
            tags: parsedTags,
          },
          {
            ...(fetchImpl ? { fetchImpl } : {}),
            idempotencyKey,
          },
        )
        if (!mountedRef.current || epoch !== authEpochRef.current) return
        if (editorSession === editorSessionRef.current) {
          createIdemKeyRef.current = null
        }
        loadGenRef.current += 1
        mutationGenRef.current += 1
        setLoading(false)
        setItems((prev) => (prev.some((it) => it.id === created.id) ? prev : [...prev, created]))
      }
      onMutated?.()
      if (editorSession === editorSessionRef.current) {
        closeForm()
      }
    } catch (err) {
      if (mountedRef.current && epoch === authEpochRef.current && editorSession === editorSessionRef.current) {
        setFormError(err instanceof Error ? err.message : 'Could not save snippet.')
      }
    } finally {
      if (mountedRef.current && epoch === authEpochRef.current && editorSession === editorSessionRef.current) {
        setSaving(false)
      }
    }
  }

  const handleDelete = async (snippet: SnippetItem) => {
    const epoch = authEpochRef.current
    setError(null)
    try {
      await deleteSnippet(snippet.id, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current || epoch !== authEpochRef.current) return
      saveGenByIdRef.current.set(snippet.id, (saveGenByIdRef.current.get(snippet.id) ?? 0) + 1)
      loadGenRef.current += 1
      mutationGenRef.current += 1
      setLoading(false)
      setItems((prev) => prev.filter((it) => it.id !== snippet.id))
      if (editingId === snippet.id) closeForm()
      onMutated?.()
    } catch (err) {
      if (mountedRef.current && epoch === authEpochRef.current) {
        setError(err instanceof Error ? err.message : 'Could not delete snippet.')
      }
    }
  }

  const persistOrder = useCallback(
    async (nextFullOrder: SnippetItem[]) => {
      if (reordering) return
      const previous = items
      const epoch = authEpochRef.current
      const myMutationGen = ++mutationGenRef.current
      const myReorderGen = ++reorderGenRef.current
      loadGenRef.current += 1
      setLoading(false)
      setItems(nextFullOrder.map((it, idx) => ({ ...it, order_index: idx })))
      setReordering(true)
      setError(null)
      try {
        const res = await reorderSnippets(
          nextFullOrder.map((it) => it.id),
          { ...(fetchImpl ? { fetchImpl } : {}) },
        )
        if (!mountedRef.current || epoch !== authEpochRef.current) return
        if (myMutationGen === mutationGenRef.current) {
          loadGenRef.current += 1
          setItems(res.snippets)
        }
        onMutated?.()
      } catch (err) {
        if (!mountedRef.current || epoch !== authEpochRef.current) return
        if (myMutationGen === mutationGenRef.current) {
          setItems(previous)
        } else {
          void loadSnippets()
        }
        setError(err instanceof Error ? err.message : 'Could not save snippet order.')
      } finally {
        if (mountedRef.current && epoch === authEpochRef.current && myReorderGen === reorderGenRef.current) {
          setReordering(false)
        }
      }
    },
    [fetchImpl, items, loadSnippets, onMutated, reordering],
  )

  const handleMove = (id: string, direction: -1 | 1) => {
    if (reordering) return
    const visibleIds = visibleItems.map((it) => it.id)
    const visIdx = visibleIds.indexOf(id)
    const targetVisIdx = visIdx + direction
    if (visIdx < 0 || targetVisIdx < 0 || targetVisIdx >= visibleIds.length) return
    const swapTargetId = visibleIds[targetVisIdx]!
    const next = [...items]
    const fromFull = next.findIndex((it) => it.id === id)
    const toFull = next.findIndex((it) => it.id === swapTargetId)
    if (fromFull < 0 || toFull < 0) return
    const [moved] = next.splice(fromFull, 1)
    next.splice(toFull, 0, moved!)
    void persistOrder(next)
  }

  const handleDragStart = (e: DragEvent<HTMLElement>, id: string) => {
    if (reordering) {
      e.preventDefault()
      return
    }
    setDraggingId(id)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }

  const handleDragOver = (e: DragEvent<HTMLElement>, id: string) => {
    if (reordering) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dragOverId !== id) setDragOverId(id)
  }

  const handleDrop = (e: DragEvent<HTMLElement>, targetId: string) => {
    e.preventDefault()
    if (reordering) {
      setDraggingId(null)
      setDragOverId(null)
      return
    }
    const sourceId = draggingId || e.dataTransfer.getData('text/plain')
    setDraggingId(null)
    setDragOverId(null)
    if (!sourceId || sourceId === targetId) return
    const next = [...items]
    const fromIdx = next.findIndex((it) => it.id === sourceId)
    const toIdx = next.findIndex((it) => it.id === targetId)
    if (fromIdx < 0 || toIdx < 0) return
    const [moved] = next.splice(fromIdx, 1)
    next.splice(toIdx, 0, moved!)
    void persistOrder(next)
  }

  const handleDragEnd = () => {
    setDraggingId(null)
    setDragOverId(null)
  }

  return (
    <div className={css.root} data-testid="snippets-screen">
      <ScreenHeader
        eyebrow="QUICK COPY"
        title="Snippets"
      />

      <div className={css.toolbar}>
        <div className={css.toolbarLeft}>
          <div className={css.searchWrap}>
            <span className={css.searchIcon}>
              <Icon name="search" size={14} />
            </span>
            <input
              ref={searchRef}
              type="search"
              className={css.searchInput}
              placeholder="Search snippets, lines, or tags…"
              aria-label="Search snippets"
              data-testid="snippets-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <span className={css.searchKbd} aria-hidden="true">/</span>
          </div>

          <select
            className={css.select}
            aria-label="Filter by workspace"
            data-testid="snippets-workspace-filter"
            value={workspaceFilter}
            onChange={(e) => setWorkspaceFilter(e.target.value)}
          >
            <option value="">All workspaces</option>
            {workspaceChoices.map((ws) => (
              <option key={ws} value={ws}>
                {ws}
              </option>
            ))}
          </select>
        </div>

        <div className={css.toolbarRight}>
          <label className={css.autoClearToggle}>
            <input
              type="checkbox"
              checked={clipboard.autoClearSensitive}
              onChange={(e) => clipboard.setAutoClearSensitive(e.target.checked)}
              data-testid="snippets-autoclear-toggle"
            />
            <span>Auto-clear sensitive clipboard (30s)</span>
          </label>

          <button
            type="button"
            className={css.primaryBtn}
            onClick={openCreateForm}
            data-testid="snippets-new-btn"
          >
            <Icon name="plus" size={14} />
            <span>New snippet</span>
          </button>
        </div>
      </div>

      {clipboard.copiedLabel ? (
        <div
          role={clipboard.copyFailed ? 'alert' : 'status'}
          aria-live="polite"
          data-testid="snippets-copy-banner"
          className={
            clipboard.copyFailed
              ? css.errorBanner
              : `${css.banner} ${clipboard.isSensitive ? css.sensitiveBanner : ''}`
          }
        >
          <span>
            {clipboard.copiedLabel}
            {clipboard.clearCountdownSec !== null
              ? ` — clearing clipboard in ${clipboard.clearCountdownSec}s`
              : ''}
          </span>
          {clipboard.clearCountdownSec !== null ? (
            <button
              type="button"
              className={css.secondaryBtn}
              onClick={() => void clipboard.clearClipboardNow()}
              data-testid="snippets-clear-clipboard-now"
            >
              Clear now
            </button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div role="alert" className={css.errorBanner} data-testid="snippets-error">
          <span>{error}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => void loadSnippets()}>
            Retry
          </button>
        </div>
      ) : null}

      {formOpen ? (
        <form className={css.formCard} onSubmit={handleSubmitForm} data-testid="snippets-form">
          <div className={css.formHeader}>
            <h2 className={css.formTitle}>{editingId ? 'Edit snippet' : 'New multi-line snippet'}</h2>
            <button
              type="button"
              className={css.iconBtn}
              aria-label="Close form"
              onClick={closeForm}
            >
              <Icon name="close" size={15} />
            </button>
          </div>

          <div className={css.formGrid}>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor="snippet-title">Title</label>
              <input
                id="snippet-title"
                className={css.input}
                type="text"
                placeholder="e.g. Office Address or Bank Transfer Details"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor="snippet-workspace">Workspace (optional)</label>
              <select
                id="snippet-workspace"
                className={css.select}
                value={formWorkspace}
                onChange={(e) => setFormWorkspace(e.target.value)}
              >
                <option value="">All workspaces (shared)</option>
                {workspaceChoices.map((ws) => (
                  <option key={ws} value={ws}>
                    {ws}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="snippet-body">
              Lines (press Enter for each individually copyable line)
            </label>
            <textarea
              id="snippet-body"
              className={css.textarea}
              placeholder={'Line 1: Suite 402, Harbor View Plaza\nLine 2: 120 Marina Road\nLine 3: Kochi 682011'}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              required
            />
          </div>

          <div className={css.formGrid}>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor="snippet-media-ref">
                Media / image reference (optional)
              </label>
              <input
                id="snippet-media-ref"
                className={css.input}
                type="text"
                placeholder="e.g. office-map-card.png"
                value={mediaRef}
                onChange={(e) => setMediaRef(e.target.value)}
              />
            </div>

            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor="snippet-tags">Tags (comma-separated)</label>
              <input
                id="snippet-tags"
                className={css.input}
                type="text"
                placeholder="address, shipping"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
              />
            </div>
          </div>

          <div className={css.field}>
            <span className={css.fieldLabel}>Sensitivity</span>
            <div className={css.sensitivityRow} role="radiogroup" aria-label="Snippet sensitivity">
              <label
                className={`${css.sensOption} ${sensitivity === 'ordinary' ? css.sensOptionActive : ''}`}
              >
                <input
                  type="radio"
                  name="snippet-sensitivity"
                  value="ordinary"
                  checked={sensitivity === 'ordinary'}
                  onChange={() => setSensitivity('ordinary')}
                />
                <span>Ordinary</span>
              </label>
              <label
                className={`${css.sensOption} ${sensitivity === 'sensitive' ? css.sensOptionSensitiveActive : ''}`}
              >
                <input
                  type="radio"
                  name="snippet-sensitivity"
                  value="sensitive"
                  checked={sensitivity === 'sensitive'}
                  onChange={() => setSensitivity('sensitive')}
                />
                <Icon name="lock" size={13} />
                <span>Sensitive (30s clipboard auto-clear)</span>
              </label>
            </div>
            <p className={css.formHint}>
              Snippets support Ordinary and Sensitive levels only — never store Vault secrets or patient/PHI data here.
            </p>
          </div>

          {formError ? (
            <div role="alert" className={css.errorBanner} data-testid="snippets-form-error">
              <span>{formError}</span>
            </div>
          ) : null}

          <div className={css.formActions}>
            <button type="button" className={css.secondaryBtn} onClick={closeForm}>
              Cancel
            </button>
            <button type="submit" className={css.primaryBtn} disabled={saving} data-testid="snippets-save-btn">
              {saving ? 'Saving…' : editingId ? 'Save changes' : 'Create snippet'}
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <div className={css.emptyCard} data-testid="snippets-loading">
          Loading snippets…
        </div>
      ) : visibleItems.length === 0 ? (
        <div className={css.emptyCard} data-testid="snippets-empty">
          <p style={{ margin: '0 0 10px' }}>
            {items.length === 0
              ? 'No snippets yet. Create a multi-line card for addresses, bank details, or frequent replies.'
              : 'No snippets match your current filter.'}
          </p>
          {items.length === 0 ? (
            <button type="button" className={css.primaryBtn} onClick={openCreateForm}>
              <Icon name="plus" size={14} />
              <span>Create first snippet</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div className={css.grid} data-testid="snippets-grid">
          {visibleItems.map((snippet, visIdx) => {
            const cardCopyKey = `card:${snippet.id}`
            const isCardCopied = clipboard.copiedKey === cardCopyKey
            return (
              <article
                key={snippet.id}
                draggable
                onDragStart={(e) => handleDragStart(e, snippet.id)}
                onDragOver={(e) => handleDragOver(e, snippet.id)}
                onDrop={(e) => handleDrop(e, snippet.id)}
                onDragEnd={handleDragEnd}
                className={`${css.card} ${draggingId === snippet.id ? css.cardDragging : ''} ${dragOverId === snippet.id ? css.cardDragOver : ''}`}
                data-testid={`snippet-card-${snippet.id}`}
              >
                <div className={css.cardHeader}>
                  <div className={css.cardTitleGroup}>
                    <span className={css.dragHandle} title="Drag to reorder" aria-hidden="true">
                      <Icon name="grip" size={14} />
                    </span>
                    <h3 className={css.cardTitle}>{snippet.title}</h3>
                  </div>

                  <div className={css.cardActions}>
                    <button
                      type="button"
                      className={css.iconBtn}
                      aria-label={`Copy full snippet ${snippet.title}`}
                      title="Copy full card"
                      data-testid={`snippet-copy-card-${snippet.id}`}
                      onClick={() =>
                        void clipboard.copyText(snippet.body, {
                          key: cardCopyKey,
                          label: `Copied "${snippet.title}"`,
                          sensitivity: snippet.sensitivity,
                        })
                      }
                    >
                      <Icon name={isCardCopied ? 'check' : 'copy'} size={14} />
                    </button>
                    <button
                      type="button"
                      className={css.iconBtn}
                      aria-label={`Move ${snippet.title} up`}
                      title="Move up"
                      disabled={visIdx === 0 || reordering}
                      data-testid={`snippet-move-up-${snippet.id}`}
                      onClick={() => handleMove(snippet.id, -1)}
                    >
                      <Icon name="arrowUp" size={14} />
                    </button>
                    <button
                      type="button"
                      className={css.iconBtn}
                      aria-label={`Move ${snippet.title} down`}
                      title="Move down"
                      disabled={visIdx === visibleItems.length - 1 || reordering}
                      data-testid={`snippet-move-down-${snippet.id}`}
                      onClick={() => handleMove(snippet.id, 1)}
                    >
                      <Icon name="arrowDown" size={14} />
                    </button>
                    <button
                      type="button"
                      className={css.iconBtn}
                      aria-label={`Edit ${snippet.title}`}
                      title="Edit snippet"
                      data-testid={`snippet-edit-${snippet.id}`}
                      onClick={() => openEditForm(snippet)}
                    >
                      <Icon name="edit" size={14} />
                    </button>
                    <button
                      type="button"
                      className={`${css.iconBtn} ${css.iconBtnDanger}`}
                      aria-label={`Delete ${snippet.title}`}
                      title="Delete snippet"
                      data-testid={`snippet-delete-${snippet.id}`}
                      onClick={() => void handleDelete(snippet)}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>

                <div className={css.metaRow}>
                  {snippet.workspace ? (
                    <span className={css.pill}>{snippet.workspace}</span>
                  ) : (
                    <span className={css.pill}>All workspaces</span>
                  )}
                  {snippet.sensitivity === 'sensitive' ? (
                    <span className={`${css.pill} ${css.pillSensitive}`} data-testid={`snippet-sensitive-badge-${snippet.id}`}>
                      <Icon name="lock" size={11} />
                      <span>Sensitive</span>
                    </span>
                  ) : null}
                  {snippet.media_ref ? (
                    <span className={`${css.pill} ${css.pillMedia}`} data-testid={`snippet-media-badge-${snippet.id}`}>
                      <Icon name="image" size={11} />
                      <span>{snippet.media_ref}</span>
                    </span>
                  ) : null}
                  {snippet.tags.map((t) => (
                    <span key={t} className={css.pill}>#{t}</span>
                  ))}
                </div>

                <ul className={css.linesList}>
                  {snippet.lines.map((line, lineIdx) => {
                    const lineKey = `line:${snippet.id}:${lineIdx}`
                    const isLineCopied = clipboard.copiedKey === lineKey
                    return (
                      <li key={lineIdx} className={css.lineRow}>
                        <span className={css.lineText}>{line || ' '}</span>
                        <button
                          type="button"
                          className={css.iconBtn}
                          aria-label={`Copy line ${lineIdx + 1} of ${snippet.title}`}
                          title={`Copy line ${lineIdx + 1}`}
                          data-testid={`snippet-copy-line-${snippet.id}-${lineIdx}`}
                          onClick={() =>
                            void clipboard.copyText(line, {
                              key: lineKey,
                              label: `Copied line ${lineIdx + 1} of "${snippet.title}"`,
                              sensitivity: snippet.sensitivity,
                            })
                          }
                        >
                          <Icon name={isLineCopied ? 'check' : 'copy'} size={13} />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}
