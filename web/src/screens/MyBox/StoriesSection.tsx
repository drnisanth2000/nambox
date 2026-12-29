// R3-20 (D14): Living Timeline Story Cards in MyBox.
// Clubs multi-day, multi-sender sagas into 1 searchable canonical Living Story card
// with expandable chronological timeline, + New Story form, and manual Merge into… control.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  createStory,
  listStories,
  mergeStories,
  type CreateStoryInput,
  type ListStoriesResponse,
  type LivingStoryItem,
  type MergeStoriesResponse,
} from '../../api/wave5'
import { useOptionalWriteCount } from '../../app/ApiContext'
import { Icon } from '../../app/icons'
import { formatLocalTime } from '../../ui/formatTime'
import css from './StoriesSection.module.css'

export interface StoriesSectionProps {
  selectedWorkspace?: string
  highlightedStoryId?: string | null
  refreshTick?: number
  onListStories?: (q?: string) => Promise<ListStoriesResponse>
  onCreateStory?: (input: CreateStoryInput) => Promise<LivingStoryItem>
  onMergeStories?: (targetStoryId: string, sourceStoryId: string) => Promise<MergeStoriesResponse>
}

export function StoriesSection({
  selectedWorkspace = '',
  highlightedStoryId = null,
  refreshTick = 0,
  onListStories,
  onCreateStory,
  onMergeStories,
}: StoriesSectionProps) {
  const writeCount = useOptionalWriteCount()
  const [stories, setStories] = useState<LivingStoryItem[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [newFormOpen, setNewFormOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newVendor, setNewVendor] = useState('')
  const [newRefNo, setNewRefNo] = useState('')
  const [newFolder, setNewFolder] = useState('')
  const [newSummary, setNewSummary] = useState('')
  const [savingNew, setSavingNew] = useState(false)

  const [mergeSourceId, setMergeSourceId] = useState<string | null>(null)
  const [mergeTargetId, setMergeTargetId] = useState<string>('')
  const [merging, setMerging] = useState(false)

  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const reqSeqRef = useRef(0)

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setDebouncedQuery('')
      return
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 150)
    return () => clearTimeout(timer)
  }, [query])

  // Auto-expand a deep-linked story from ⌘K (/mybox?story=<id>) and clear any conflicting search query
  useEffect(() => {
    if (!highlightedStoryId) return
    setQuery('')
    setDebouncedQuery('')
    setExpandedIds((prev) => ({ ...prev, [highlightedStoryId]: true }))
  }, [highlightedStoryId])

  const loadStories = useCallback(async (searchText: string) => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    try {
      const res = onListStories
        ? await onListStories(searchText || undefined)
        : await listStories(searchText || undefined, { silent401: true })
      if (seq !== reqSeqRef.current) return
      setStories(res.items)
      setErrorMessage(null)
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      setStories([])
      setErrorMessage(err instanceof Error && err.message.trim() ? err.message : 'Could not load living stories.')
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [onListStories])

  useEffect(() => {
    void loadStories(debouncedQuery)
  }, [debouncedQuery, loadStories, refreshTick, reloadTick, writeCount])

  useEffect(() => {
    const onUpdated = () => setReloadTick((n) => n + 1)
    const onErased = () => {
      reqSeqRef.current += 1
      setStories([])
      setExpandedIds({})
      setMergeSourceId(null)
      setMergeTargetId('')
      setStatusMessage(null)
      setErrorMessage(null)
      setReloadTick((n) => n + 1)
    }
    const onClear = () => {
      reqSeqRef.current += 1
      setStories([])
      setLoading(false)
      setExpandedIds({})
      setMergeSourceId(null)
      setMergeTargetId('')
      setStatusMessage(null)
      setErrorMessage(null)
    }
    const onOpenStory = (evt: Event) => {
      const detail = (evt as CustomEvent<{ storyId?: string }>).detail
      const id = typeof detail?.storyId === 'string' && detail.storyId.trim() ? detail.storyId.trim() : null
      if (!id) return
      setQuery('')
      setDebouncedQuery('')
      setExpandedIds((prev) => ({ ...prev, [id]: true }))
    }
    window.addEventListener('nambox:stories-updated', onUpdated)
    window.addEventListener('nambox:record-erased', onErased)
    window.addEventListener('nambox:unauthorized', onClear)
    window.addEventListener('nambox:logout', onClear)
    window.addEventListener('nambox:open-story', onOpenStory)
    return () => {
      window.removeEventListener('nambox:stories-updated', onUpdated)
      window.removeEventListener('nambox:record-erased', onErased)
      window.removeEventListener('nambox:unauthorized', onClear)
      window.removeEventListener('nambox:logout', onClear)
      window.removeEventListener('nambox:open-story', onOpenStory)
    }
  }, [])

  const visibleStories = useMemo(() => {
    const ws = selectedWorkspace.trim().toLowerCase()
    if (!ws) return stories
    return stories.filter((s) => Boolean(s.workspace && s.workspace.trim().toLowerCase() === ws))
  }, [selectedWorkspace, stories])

  function toggleExpanded(storyId: string) {
    setExpandedIds((prev) => ({ ...prev, [storyId]: !prev[storyId] }))
  }

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault()
    const title = newTitle.trim()
    if (!title || savingNew) return
    setSavingNew(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const input: CreateStoryInput = {
        title,
        ...(newVendor.trim() ? { vendor: newVendor.trim() } : {}),
        ...(newRefNo.trim() ? { reference_no: newRefNo.trim() } : {}),
        ...(newFolder.trim() ? { filing_folder: newFolder.trim() } : {}),
        ...(newSummary.trim() ? { story_summary: newSummary.trim() } : {}),
        ...(selectedWorkspace.trim() ? { workspace: selectedWorkspace.trim() } : {}),
      }
      const created = onCreateStory ? await onCreateStory(input) : await createStory(input)
      reqSeqRef.current += 1
      setLoading(false)
      setStories((prev) => [created, ...prev.filter((s) => s.id !== created.id)])
      setExpandedIds((prev) => ({ ...prev, [created.id]: true }))
      setNewTitle('')
      setNewVendor('')
      setNewRefNo('')
      setNewFolder('')
      setNewSummary('')
      setNewFormOpen(false)
      setStatusMessage(`Created story "${created.title}".`)
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not create story.')
    } finally {
      setSavingNew(false)
    }
  }

  async function handleConfirmMerge(sourceStory: LivingStoryItem) {
    if (!mergeTargetId || merging) return
    const targetStory = stories.find((s) => s.id === mergeTargetId)
    setMerging(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const res = onMergeStories
        ? await onMergeStories(mergeTargetId, sourceStory.id)
        : await mergeStories(mergeTargetId, sourceStory.id)
      reqSeqRef.current += 1
      setLoading(false)
      setStories((prev) => {
        const remaining = prev.filter((s) => s.id !== sourceStory.id)
        if (res.story) {
          return remaining.map((s) => (s.id === res.story!.id ? res.story! : s))
        }
        return remaining
      })
      setMergeSourceId(null)
      setMergeTargetId('')
      setStatusMessage(
        `Merged "${sourceStory.title}" into "${targetStory?.title ?? 'selected story'}".`,
      )
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not merge stories.')
    } finally {
      setMerging(false)
    }
  }

  return (
    <section
      className={css.section}
      aria-label="Living Stories"
      data-testid="living-stories-section"
    >
      <div className={css.header}>
        <div className={css.titleGroup}>
          <Icon name="memory" size={16} />
          <h2 className={css.title}>Living Stories</h2>
          <span className={css.countBadge}>{visibleStories.length}</span>
        </div>

        <div className={css.controls}>
          <div className={css.searchWrap}>
            <Icon name="search" size={13} />
            <input
              type="search"
              className={css.searchInput}
              aria-label="Search living stories"
              placeholder="Search stories, vendor, ref…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button
            type="button"
            className={css.primaryBtn}
            data-testid="new-story-toggle-btn"
            onClick={() => {
              setNewFormOpen((open) => !open)
              setErrorMessage(null)
            }}
          >
            <Icon name="plus" size={13} />
            <span>+ New Story</span>
          </button>
        </div>
      </div>

      {statusMessage ? (
        <div role="status" className={css.statusBar} data-testid="stories-status-bar">
          {statusMessage}
        </div>
      ) : null}
      {errorMessage ? (
        <div role="alert" className={css.errorBar}>
          {errorMessage}
        </div>
      ) : null}

      {newFormOpen ? (
        <form
          className={css.newForm}
          data-testid="new-story-form"
          onSubmit={(e) => void handleCreateSubmit(e)}
        >
          <div className={css.formGrid}>
            <input
              type="text"
              className={css.input}
              aria-label="Story title"
              placeholder="Story title (e.g. Health Policy Renewal 2026)"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              required
            />
            <input
              type="text"
              className={css.input}
              aria-label="Vendor"
              placeholder="Vendor (optional)"
              value={newVendor}
              onChange={(e) => setNewVendor(e.target.value)}
            />
            <input
              type="text"
              className={css.input}
              aria-label="Reference number"
              placeholder="Reference / Policy / Invoice No. (optional)"
              value={newRefNo}
              onChange={(e) => setNewRefNo(e.target.value)}
            />
            <input
              type="text"
              className={css.input}
              aria-label="Saved folder path"
              placeholder="Drive / Local folder path (optional)"
              value={newFolder}
              onChange={(e) => setNewFolder(e.target.value)}
            />
          </div>
          <input
            type="text"
            className={css.input}
            aria-label="Living summary"
            placeholder="Living summary (optional)"
            value={newSummary}
            onChange={(e) => setNewSummary(e.target.value)}
          />
          <div className={css.formActions}>
            <button
              type="button"
              className={css.secondaryBtn}
              onClick={() => setNewFormOpen(false)}
              disabled={savingNew}
            >
              Cancel
            </button>
            <button
              type="submit"
              className={css.primaryBtn}
              data-testid="create-story-submit-btn"
              disabled={!newTitle.trim() || savingNew}
            >
              {savingNew ? 'Creating…' : 'Create Story'}
            </button>
          </div>
        </form>
      ) : null}

      {loading && visibleStories.length === 0 ? (
        <p className={css.empty}>Loading living stories…</p>
      ) : visibleStories.length === 0 && !errorMessage ? (
        <p className={css.empty}>
          No living stories yet. Link related emails from a proposal or click + New Story to start a timeline.
        </p>
      ) : visibleStories.length === 0 ? null : (
        <ul className={css.cards}>
          {visibleStories.map((story) => {
            const expanded = Boolean(expandedIds[story.id])
            const otherStories = stories.filter((s) => s.id !== story.id)
            const mergeOpen = mergeSourceId === story.id
            const highlighted = highlightedStoryId === story.id

            return (
              <li
                key={story.id}
                className={`${css.card} ${highlighted ? css.cardHighlighted : ''}`}
                data-testid={`living-story-card-${story.id}`}
              >
                <div className={css.cardTop}>
                  <div className={css.cardTitleBlock}>
                    <h3 className={css.cardTitle}>{story.title}</h3>
                    <div className={css.metaRow}>
                      {story.vendor ? <span className={css.metaPill}>{story.vendor}</span> : null}
                      {story.reference_no ? (
                        <span className={css.metaPill}>Ref {story.reference_no}</span>
                      ) : null}
                      {story.filing_folder ? (
                        <span className={css.folderBadge} data-testid={`story-folder-${story.id}`}>
                          <Icon name="file" size={11} />
                          <span>{story.filing_folder}</span>
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className={css.cardActions}>
                    <button
                      type="button"
                      className={css.secondaryBtn}
                      aria-expanded={expanded}
                      data-testid={`story-timeline-toggle-${story.id}`}
                      onClick={() => toggleExpanded(story.id)}
                    >
                      <Icon name={expanded ? 'chev' : 'chevronRight'} size={12} />
                      <span>
                        {story.linked_mails.length === 1
                          ? '1 linked email'
                          : `${story.linked_mails.length} linked emails`}
                      </span>
                    </button>

                    {otherStories.length > 0 ? (
                      <button
                        type="button"
                        className={css.secondaryBtn}
                        data-testid={`story-merge-open-${story.id}`}
                        onClick={() => {
                          if (mergeOpen) {
                            setMergeSourceId(null)
                            setMergeTargetId('')
                          } else {
                            setMergeSourceId(story.id)
                            setMergeTargetId(otherStories[0]?.id ?? '')
                          }
                        }}
                      >
                        Merge into…
                      </button>
                    ) : null}
                  </div>
                </div>

                {story.summary ? <p className={css.summary}>{story.summary}</p> : null}

                {mergeOpen ? (
                  <div className={css.mergeRow} data-testid={`story-merge-panel-${story.id}`}>
                    <label htmlFor={`merge-select-${story.id}`} className={css.timelineSender}>
                      Merge into:
                    </label>
                    <select
                      id={`merge-select-${story.id}`}
                      aria-label={`Select target story to merge ${story.title} into`}
                      className={css.mergeSelect}
                      value={mergeTargetId}
                      onChange={(e) => setMergeTargetId(e.target.value)}
                    >
                      {otherStories.map((target) => (
                        <option key={target.id} value={target.id}>
                          {target.title}
                          {target.reference_no ? ` (Ref ${target.reference_no})` : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={css.primaryBtn}
                      data-testid={`story-merge-confirm-${story.id}`}
                      disabled={!mergeTargetId || merging}
                      onClick={() => void handleConfirmMerge(story)}
                    >
                      {merging ? 'Merging…' : 'Confirm Merge'}
                    </button>
                    <button
                      type="button"
                      className={css.secondaryBtn}
                      disabled={merging}
                      onClick={() => {
                        setMergeSourceId(null)
                        setMergeTargetId('')
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : null}

                {expanded ? (
                  story.linked_mails.length === 0 ? (
                    <p className={css.empty}>No emails linked to this story yet.</p>
                  ) : (
                    <ol className={css.timeline} data-testid={`story-timeline-${story.id}`}>
                      {story.linked_mails.map((item) => (
                        <li key={item.mail_id} className={css.timelineItem}>
                          <span className={css.timelineDot} aria-hidden="true" />
                          <div className={css.timelineHeader}>
                            <span className={css.timelineSubject}>{item.subject}</span>
                            {item.timestamp ? (
                              <span className={css.timelineTime}>
                                {formatLocalTime(item.timestamp)}
                              </span>
                            ) : null}
                          </div>
                          <span className={css.timelineSender}>{item.sender}</span>
                          {item.summary ? (
                            <p className={css.timelineSummary}>{item.summary}</p>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  )
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
