// GB3 (V2-07): global ⌘K / Ctrl+K command & search palette.
// Searches screens, workspaces, Gmail tabs/labels, and cached synthetic/ordinary records.
// Held possible patient mail is never surfaced beyond its generic held title.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { SlimRecordItem } from '../api/contract'
import { CF_REAUTH_EVENT } from '../api/http/transport'
import { GMAIL_TABS, type WorkspaceOption } from '../api/mailV2'
import { runSemanticSearch, type SemanticSearchHit } from '../api/inboxDrop'
import { listStories, type LivingStoryItem } from '../api/wave5'
import { useV2Api } from './ApiContext'
import { Icon, type IconName } from './icons'
import { navigate, workspacePath } from './router'
import css from './CommandPalette.module.css'

export interface CommandPaletteProps {
  open: boolean
  workspaces: readonly WorkspaceOption[]
  labels: readonly string[]
  onClose: () => void
  onOpenNew?: (opener?: HTMLElement | null) => void
}

interface PaletteItem {
  id: string
  label: string
  snippet?: string
  group: 'Screens' | 'Workspaces' | 'Mail tabs' | 'Labels' | 'Living Stories' | 'Semantic matches' | 'Records' | 'Actions'
  keywords: string
  icon: IconName
  run: () => void
}

const SCREEN_ITEMS: ReadonlyArray<{ label: string; to: string; icon: IconName; keywords: string }> = [
  { label: 'Inbox', to: '/inbox', icon: 'inbox', keywords: 'mail messages email cleanup triage' },
  { label: 'Outbox', to: '/outbox', icon: 'out', keywords: 'drafts sent pending approvals rules history ledger' },
  { label: 'MyBox', to: '/mybox', icon: 'box', keywords: 'lifemap today library saved notes money upi' },
  { label: 'Finance', to: '/finance', icon: 'finance', keywords: 'invoices bills bank statements reconciliation ca export imprint zoho accounting' },
  { label: 'Settings', to: '/settings', icon: 'gear', keywords: 'preferences theme kill switch' },
  { label: 'Devices', to: '/devices', icon: 'device', keywords: 'mac helper pairing passkey' },
  { label: 'Study', to: '/study', icon: 'shield', keywords: 'blind comparison evaluation' },
  { label: 'Audit', to: '/audit', icon: 'audit', keywords: 'log history events' },
  { label: 'First-run setup', to: '/setup', icon: 'gear', keywords: 'onboarding setup' },
]

export function CommandPalette({ open, workspaces, labels, onClose, onOpenNew }: CommandPaletteProps) {
  if (!open) return null
  return (
    <OpenCommandPalette
      workspaces={workspaces}
      labels={labels}
      onClose={onClose}
      {...(onOpenNew ? { onOpenNew } : {})}
    />
  )
}

function OpenCommandPalette({
  workspaces,
  labels,
  onClose,
  onOpenNew,
}: Omit<CommandPaletteProps, 'open'>) {
  const v2Api = useV2Api()
  const [query, setQuery] = useState('')
  const [semanticMode, setSemanticMode] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [recordHits, setRecordHits] = useState<SlimRecordItem[]>([])
  const [storyHits, setStoryHits] = useState<LivingStoryItem[]>([])
  const [semanticResult, setSemanticResult] = useState<{ query: string; hits: SemanticSearchHit[] }>({
    query: '',
    hits: [],
  })
  const [semanticFallback, setSemanticFallback] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const handedOffRef = useRef(false)
  const searchSeqRef = useRef(0)

  // R5 + R3-20 + V2-37: Server-side slim-query search across records & Living Stories,
  // plus optional Privacy-First Hybrid Semantic Search when toggled on (graceful fallback when offline).
  useEffect(() => {
    const trimmed = query.trim()
    const seq = ++searchSeqRef.current
    const delay = trimmed ? 120 : 0
    const timer = setTimeout(() => {
      void v2Api
        .queryRecordsSlim({
          ...(trimmed ? { q: trimmed } : {}),
          limit: 25,
        })
        .then((page) => {
          if (seq === searchSeqRef.current) setRecordHits(page.items)
        })
        .catch(() => {
          if (seq === searchSeqRef.current) setRecordHits([])
        })
      void listStories(trimmed || undefined, { silent401: true, limit: 20 })
        .then((res) => {
          if (seq === searchSeqRef.current) setStoryHits(res.items)
        })
        .catch(() => {
          if (seq === searchSeqRef.current) setStoryHits([])
        })

      if (semanticMode && trimmed.length >= 2) {
        void runSemanticSearch({ query: trimmed, limit: 15, silent401: true })
          .then((res) => {
            if (seq === searchSeqRef.current) {
              setSemanticResult({ query: trimmed, hits: res.results })
              setSemanticFallback(false)
            }
          })
          .catch(() => {
            if (seq === searchSeqRef.current) {
              setSemanticResult({ query: trimmed, hits: [] })
              setSemanticFallback(true)
            }
          })
      } else if (seq === searchSeqRef.current) {
        setSemanticResult({ query: '', hits: [] })
        setSemanticFallback(false)
      }
    }, delay)
    return () => clearTimeout(timer)
  }, [query, semanticMode, v2Api])

  // V2-25: Deterministically wipe cached search results on record erasure, CF re-auth, or 401.
  useEffect(() => {
    const wipeSearchState = () => {
      searchSeqRef.current += 1
      setRecordHits([])
      setStoryHits([])
      setSemanticResult({ query: '', hits: [] })
      setSemanticFallback(false)
    }
    window.addEventListener('nambox:record-erased', wipeSearchState)
    window.addEventListener(CF_REAUTH_EVENT, wipeSearchState)
    window.addEventListener('nambox:unauthorized', wipeSearchState)
    return () => {
      window.removeEventListener('nambox:record-erased', wipeSearchState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeSearchState)
      window.removeEventListener('nambox:unauthorized', wipeSearchState)
    }
  }, [])

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    handedOffRef.current = false
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    const onWindowKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKey)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', onWindowKey)
      if (!handedOffRef.current) {
        openerRef.current?.focus()
      }
    }
  }, [onClose])

  const items = useMemo<PaletteItem[]>(() => {
    const all: PaletteItem[] = []
    if (onOpenNew) {
      all.push({
        id: 'action:new',
        label: 'New message or record',
        group: 'Actions',
        keywords: 'compose create draft new',
        icon: 'plus',
        run: () => {
          handedOffRef.current = true
          const opener = openerRef.current
          onClose()
          onOpenNew(opener)
        },
      })
    }
    for (const s of SCREEN_ITEMS) {
      all.push({
        id: `screen:${s.to}`,
        label: s.label,
        group: 'Screens',
        keywords: s.keywords,
        icon: s.icon,
        run: () => {
          navigate(s.to)
          onClose()
        },
      })
    }
    for (const ws of workspaces) {
      all.push({
        id: `ws:${ws.key}`,
        label: ws.label,
        group: 'Workspaces',
        keywords: `workspace tag ${ws.key.toLowerCase()} ${ws.label.toLowerCase()}`,
        icon: 'bldg',
        run: () => {
          navigate(workspacePath(ws.key))
          onClose()
        },
      })
    }
    for (const tab of GMAIL_TABS) {
      all.push({
        id: `tab:${tab.key}`,
        label: `${tab.label} mail`,
        group: 'Mail tabs',
        keywords: `gmail tab ${tab.label.toLowerCase()} ${tab.readOnly ? 'read-only' : ''}`,
        icon: tab.readOnly ? 'shield' : 'inbox',
        run: () => {
          navigate(`/inbox?tab=${encodeURIComponent(tab.key)}`)
          onClose()
        },
      })
    }
    for (const label of labels) {
      all.push({
        id: `label:${label}`,
        label,
        group: 'Labels',
        keywords: `gmail label ${label.toLowerCase()}`,
        icon: 'tag',
        run: () => {
          navigate(`/inbox?label=${encodeURIComponent(label)}`)
          onClose()
        },
      })
    }
    for (const story of storyHits) {
      const displayLabel = story.reference_no
        ? `${story.title} (Ref ${story.reference_no})`
        : story.title
      const linkedKeywords = story.linked_mails
        .map((m) => `${m.subject} ${m.sender} ${m.summary ?? ''}`)
        .join(' ')
        .toLowerCase()
      all.push({
        id: `story:${story.id}`,
        label: displayLabel,
        group: 'Living Stories',
        keywords: `story living timeline ${story.title.toLowerCase()} ${(story.vendor ?? '').toLowerCase()} ${(story.reference_no ?? '').toLowerCase()} ${(story.summary ?? '').toLowerCase()} ${(story.filing_folder ?? '').toLowerCase()} ${linkedKeywords}`,
        icon: 'memory',
        run: () => {
          navigate(`/mybox?story=${encodeURIComponent(story.id)}`)
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('nambox:open-story', { detail: { storyId: story.id } }))
          }
          onClose()
        },
      })
    }
    const trimmedQuery = query.trim()
    if (semanticMode && semanticResult.query === trimmedQuery && semanticResult.hits.length > 0) {
      for (const hit of semanticResult.hits) {
        const isMail = hit.kind === 'mail'
        all.push({
          id: `sem:${hit.record_id}`,
          label: hit.title,
          ...(hit.snippet ? { snippet: hit.snippet } : {}),
          group: 'Semantic matches',
          keywords: `${hit.kind} ${hit.title.toLowerCase()} ${hit.snippet.toLowerCase()} ${hit.workspaces.join(' ').toLowerCase()} ${hit.tags.join(' ').toLowerCase()}`,
          icon: isMail ? 'inbox' : 'box',
          run: () => {
            navigate(`${isMail ? '/inbox' : '/mybox'}?record=${encodeURIComponent(hit.record_id)}`)
            onClose()
          },
        })
      }
    }
    for (const row of recordHits) {
      if (row.trashed) continue
      const held = row.sensitivity === 'phi' || row.sensitivity === 'vault' || typeof row.fields.held === 'string'
      const title = held
        ? 'Held: possible patient mail'
        : (typeof row.fields.title === 'string' && row.fields.title.trim()
          ? row.fields.title.trim()
          : typeof row.fields.subject === 'string' && row.fields.subject.trim()
            ? row.fields.subject.trim()
            : `Untitled ${row.kind}`)
      const sender = held ? '' : (typeof row.fields.sender === 'string' ? row.fields.sender : '')
      const senderName = held ? '' : (typeof row.fields.sender_name === 'string' ? row.fields.sender_name : '')
      const keptSummary = held ? '' : (typeof row.fields.kept_summary === 'string' ? row.fields.kept_summary : '')
      const isMail = row.kind === 'mail'
      all.push({
        id: `rec:${row.id}`,
        label: title,
        group: 'Records',
        keywords: `${row.kind} ${sender.toLowerCase()} ${senderName.toLowerCase()} ${keptSummary.toLowerCase()} ${title.toLowerCase()} ${row.workspaces.join(' ').toLowerCase()} ${row.tags.join(' ').toLowerCase()}`,
        icon: held ? 'shield' : isMail ? 'inbox' : 'box',
        run: () => {
          navigate(`${isMail ? '/inbox' : '/mybox'}?record=${encodeURIComponent(row.id)}`)
          onClose()
        },
      })
    }
    const q = trimmedQuery.toLowerCase()
    if (!q) return all.slice(0, 20)
    return all.filter(
      (item) => item.group === 'Semantic matches' || item.label.toLowerCase().includes(q) || item.keywords.includes(q),
    )
  }, [labels, onClose, onOpenNew, query, recordHits, semanticMode, semanticResult, storyHits, workspaces])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  const boundedIndex = items.length === 0 ? -1 : Math.min(activeIndex, items.length - 1)
  const activeOptionId = boundedIndex >= 0 ? `palette-opt-${boundedIndex}` : undefined

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      return
    }
    if (e.key === 'Tab' && dialogRef.current) {
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      )
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement
      if (e.shiftKey && (active === first || !dialogRef.current.contains(active))) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (active === last || !dialogRef.current.contains(active))) {
        e.preventDefault()
        first.focus()
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (items.length > 0) setActiveIndex((i) => (i + 1) % items.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (items.length > 0) setActiveIndex((i) => (i - 1 + items.length) % items.length)
      return
    }
    if (e.key === 'Enter' && e.target === inputRef.current && boundedIndex >= 0) {
      e.preventDefault()
      items[boundedIndex]?.run()
    }
  }

  return (
    <div
      className={css.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={onKeyDown}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Search NamBox" className={css.dialog}>
        <div className={css.inputRow}>
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={activeOptionId}
            aria-label="Search screens, workspaces, labels, and records"
            placeholder={
              semanticMode
                ? 'Semantic search (non-PHI records)…'
                : 'Search screens, workspaces, tabs, labels, or mail…'
            }
            className={css.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            aria-pressed={semanticMode}
            className={`${css.modeToggle} ${semanticMode ? css.modeToggleActive : ''}`}
            onClick={() => setSemanticMode((prev) => !prev)}
            title="Toggle privacy-first hybrid semantic search (excludes PHI and Vault records)"
          >
            Semantic
          </button>
          <button type="button" className={css.escBtn} onClick={onClose} aria-label="Close search">
            Esc
          </button>
        </div>

        <ul id="command-palette-list" role="listbox" aria-label="Search results" className={css.list}>
          {items.length === 0 ? (
            <li className={css.empty}>No matching screens, labels, or records.</li>
          ) : (
            items.map((item, idx) => {
              const selected = idx === boundedIndex
              return (
                <li key={item.id} role="presentation">
                  <button
                    id={`palette-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`${css.option} ${selected ? css.optionActive : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.run}
                  >
                    <span className={css.optionLeft}>
                      <Icon name={item.icon} size={15} />
                      <span style={{ minWidth: 0 }}>
                        <span className={css.optionLabel}>{item.label}</span>
                        {item.snippet ? <span className={css.optionSnippet}>{item.snippet}</span> : null}
                      </span>
                    </span>
                    <span className={css.optionGroup}>{item.group}</span>
                  </button>
                </li>
              )
            })
          )}
        </ul>

        <div className={css.footer}>
          <span>↑↓ Navigate</span>
          <span>↵ Open</span>
          <span>Esc Close</span>
          {semanticMode ? (
            <span>{semanticFallback ? 'Local fallback' : 'Hybrid semantic (non-PHI)'}</span>
          ) : null}
        </div>
      </div>
    </div>
  )
}
