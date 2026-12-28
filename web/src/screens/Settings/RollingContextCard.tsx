// R3-16 (#11, D8): Rolling Context Memory management card in Settings.
// Manages non-PHI Person Context Cards (multi-email IDs, role, projects, tone) and
// Project / Topic Context Cards (title, summary, 90-day auto-archive) with C3 422 leak-check surfacing.
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  deletePersonContextCard,
  deleteTopicContextCard,
  listPersonContextCards,
  listTopicContextCards,
  savePersonContextCard,
  saveTopicContextCard,
  Wave4ApiError,
  type PersonContextCard,
  type TopicContextCard,
} from '../../api/wave4'
import { Icon } from '../../app/icons'
import css from './Settings.module.css'

export interface RollingContextCardProps {
  /** Optional custom fetch implementation for deterministic unit tests. */
  fetchImpl?: typeof globalThis.fetch
}

function splitCsv(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function isLeakCheckError(err: unknown): boolean {
  if (err instanceof Wave4ApiError) {
    return err.status === 422 || err.code === 'leak_blocked'
  }
  return err instanceof Error && /422|leak_blocked|patient|phi|pii/i.test(err.message)
}

export function RollingContextCard({ fetchImpl }: RollingContextCardProps = {}) {
  const [persons, setPersons] = useState<PersonContextCard[]>([])
  const [topics, setTopics] = useState<TopicContextCard[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [leakError, setLeakError] = useState<string | null>(null)

  // Person form state
  const [editingPersonId, setEditingPersonId] = useState<string | null>(null)
  const [personName, setPersonName] = useState('')
  const [personEmails, setPersonEmails] = useState('')
  const [personRole, setPersonRole] = useState('')
  const [personProjects, setPersonProjects] = useState('')
  const [personTone, setPersonTone] = useState('')

  // Topic form state
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null)
  const [topicTitle, setTopicTitle] = useState('')
  const [topicSummary, setTopicSummary] = useState('')
  const [topicKeywords, setTopicKeywords] = useState('')

  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadAll = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const opts = { ...(fetchImpl ? { fetchImpl } : {}), silent401: true }
      const [pList, tList] = await Promise.all([
        listPersonContextCards(opts).catch((err) => {
          if (err instanceof Wave4ApiError && err.status === 404) return []
          throw err
        }),
        listTopicContextCards(opts).catch((err) => {
          if (err instanceof Wave4ApiError && err.status === 404) return []
          throw err
        }),
      ])
      if (!mountedRef.current) return
      setPersons(pList)
      setTopics(tList)
    } catch (err) {
      if (!mountedRef.current) return
      setErrorMsg(err instanceof Error ? err.message : 'Could not load rolling context cards.')
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [fetchImpl])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  function resetPersonForm() {
    setEditingPersonId(null)
    setPersonName('')
    setPersonEmails('')
    setPersonRole('')
    setPersonProjects('')
    setPersonTone('')
  }

  function startEditPerson(card: PersonContextCard) {
    setEditingPersonId(card.id)
    setPersonName(card.name)
    setPersonEmails(card.email_ids.join(', '))
    setPersonRole(card.role)
    setPersonProjects(card.projects.join(', '))
    setPersonTone(card.tone)
    setLeakError(null)
    setErrorMsg(null)
    setStatusMsg(null)
  }

  function resetTopicForm() {
    setEditingTopicId(null)
    setTopicTitle('')
    setTopicSummary('')
    setTopicKeywords('')
  }

  function startEditTopic(card: TopicContextCard) {
    setEditingTopicId(card.id)
    setTopicTitle(card.title)
    setTopicSummary(card.summary)
    setTopicKeywords((card.keywords ?? []).join(', '))
    setLeakError(null)
    setErrorMsg(null)
    setStatusMsg(null)
  }

  async function handleSavePerson(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    const name = personName.trim()
    const emails = splitCsv(personEmails)
    if (!name) {
      setErrorMsg('Enter a contact name.')
      return
    }
    if (emails.length === 0) {
      setErrorMsg('Enter at least one email address.')
      return
    }
    setSaving(true)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      const saved = await savePersonContextCard(
        {
          ...(editingPersonId ? { id: editingPersonId } : {}),
          name,
          email_ids: emails,
          role: personRole.trim(),
          projects: splitCsv(personProjects),
          tone: personTone.trim(),
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return
      setPersons((prev) => {
        const exists = prev.some((p) => p.id === saved.id)
        return exists ? prev.map((p) => (p.id === saved.id ? saved : p)) : [saved, ...prev]
      })
      resetPersonForm()
      setStatusMsg(`Saved person context card for ${saved.name}.`)
    } catch (err) {
      if (!mountedRef.current) return
      if (isLeakCheckError(err)) {
        setLeakError(
          err instanceof Error && err.message
            ? `Leak check blocked (422): ${err.message}`
            : 'Leak check blocked (422): Possible patient or sensitive personal identifier detected. Remove it before saving.',
        )
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Could not save person context card.')
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  async function handleDeletePerson(card: PersonContextCard) {
    if (saving) return
    setSaving(true)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      await deletePersonContextCard(card.id, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current) return
      setPersons((prev) => prev.filter((p) => p.id !== card.id))
      if (editingPersonId === card.id) resetPersonForm()
      setStatusMsg(`Deleted person context card for ${card.name}.`)
    } catch (err) {
      if (!mountedRef.current) return
      setErrorMsg(err instanceof Error ? err.message : 'Could not delete person context card.')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  async function handleSaveTopic(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    const title = topicTitle.trim()
    const summary = topicSummary.trim()
    if (!title || !summary) {
      setErrorMsg('Enter both a topic title and summary.')
      return
    }
    const keywords = splitCsv(topicKeywords)
    setSaving(true)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      const saved = await saveTopicContextCard(
        {
          ...(editingTopicId ? { id: editingTopicId } : {}),
          title,
          summary,
          keywords,
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current) return
      setTopics((prev) => {
        const exists = prev.some((t) => t.id === saved.id)
        return exists ? prev.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...prev]
      })
      resetTopicForm()
      setStatusMsg(`Saved topic context card "${saved.title}".`)
    } catch (err) {
      if (!mountedRef.current) return
      if (isLeakCheckError(err)) {
        setLeakError(
          err instanceof Error && err.message
            ? `Leak check blocked (422): ${err.message}`
            : 'Leak check blocked (422): Possible patient or sensitive personal identifier detected. Remove it before saving.',
        )
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Could not save topic context card.')
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  async function handleDeleteTopic(card: TopicContextCard) {
    if (saving) return
    setSaving(true)
    setErrorMsg(null)
    setLeakError(null)
    setStatusMsg(null)
    try {
      await deleteTopicContextCard(card.id, { ...(fetchImpl ? { fetchImpl } : {}) })
      if (!mountedRef.current) return
      setTopics((prev) => prev.filter((t) => t.id !== card.id))
      if (editingTopicId === card.id) resetTopicForm()
      setStatusMsg(`Deleted topic context card "${card.title}".`)
    } catch (err) {
      if (!mountedRef.current) return
      setErrorMsg(err instanceof Error ? err.message : 'Could not delete topic context card.')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <section
      className={css.card}
      aria-labelledby="settings-rolling-context"
      data-testid="rolling-context-card"
    >
      <div className={css.rowBetween}>
        <h2 id="settings-rolling-context" className={css.cardTitle}>
          Rolling Context Memory
        </h2>
        <span className={css.badge}>Non-PHI only</span>
      </div>
      <p className={css.cardLead}>
        Optional lightweight memory cards injected into non-PHI AI prompts so replies and routing stay accurate.
        Never included on Patient / Classified mail.
      </p>

      {leakError ? (
        <div
          role="alert"
          data-testid="rolling-context-leak-error"
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: '#FAE7E7',
            border: '1px solid #F3BDBD',
            color: '#B91C1C',
            fontSize: 12.5,
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            marginBottom: 12,
          }}
        >
          <Icon name="alert" size={14} />
          <span>{leakError}</span>
        </div>
      ) : null}

      {errorMsg ? (
        <p role="alert" className={css.error} style={{ marginBottom: 10 }}>
          {errorMsg}
        </p>
      ) : null}

      {statusMsg ? (
        <p role="status" className={css.meta} style={{ marginBottom: 10, color: '#1546A6' }}>
          {statusMsg}
        </p>
      ) : null}

      {loading ? (
        <p className={css.meta}>Loading rolling context cards…</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Person Context Cards */}
          <div>
            <div className={css.rowBetween} style={{ marginBottom: 6 }}>
              <strong style={{ fontSize: 13.5, color: 'var(--text, #102A43)' }}>
                Person Context Cards ({persons.length})
              </strong>
              <span className={css.meta}>
                <Icon name="lock" size={11} /> Never add patient records
              </span>
            </div>

            {persons.length > 0 ? (
              <ul
                style={{
                  listStyle: 'none',
                  padding: 0,
                  margin: '0 0 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
                data-testid="person-context-list"
              >
                {persons.map((card) => (
                  <li
                    key={card.id}
                    data-testid={`person-card-${card.id}`}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 10,
                      border: '1px solid var(--hairline, #DCE5F2)',
                      background: 'var(--ground, #EEF3FA)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text, #102A43)' }}>
                        {card.name} {card.role ? <span className={css.meta}>· {card.role}</span> : null}
                      </div>
                      <div className={css.meta} style={{ marginTop: 2 }}>
                        {card.email_ids.join(', ')}
                      </div>
                      {(card.projects.length > 0 || card.tone) ? (
                        <div className={css.meta} style={{ marginTop: 3 }}>
                          {card.projects.length > 0 ? `Projects: ${card.projects.join(', ')}` : ''}
                          {card.projects.length > 0 && card.tone ? ' · ' : ''}
                          {card.tone ? `Tone: ${card.tone}` : ''}
                        </div>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className={css.ghostButton}
                        disabled={saving}
                        data-testid={`edit-person-${card.id}`}
                        onClick={() => startEditPerson(card)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className={`${css.ghostButton} ${css.dangerButton}`}
                        disabled={saving}
                        data-testid={`delete-person-${card.id}`}
                        onClick={() => void handleDeletePerson(card)}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={css.meta} style={{ margin: '0 0 10px' }}>
                No person context cards yet.
              </p>
            )}

            <form
              onSubmit={(e) => void handleSavePerson(e)}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              data-testid="person-context-form"
            >
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
                <input
                  type="text"
                  aria-label="Person name"
                  placeholder="Name (e.g. Ritu Verma)"
                  disabled={saving}
                  value={personName}
                  onChange={(e) => setPersonName(e.target.value)}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
                />
                <input
                  type="text"
                  aria-label="Person role"
                  placeholder="Role (e.g. CA / Vendor)"
                  disabled={saving}
                  value={personRole}
                  onChange={(e) => setPersonRole(e.target.value)}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
                />
              </div>
              <input
                type="text"
                aria-label="Person email IDs"
                placeholder="Email IDs (comma-separated, e.g. ritu@firm.example, ritu.ca@alt.example)"
                disabled={saving}
                value={personEmails}
                onChange={(e) => setPersonEmails(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
              />
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
                <input
                  type="text"
                  aria-label="Person projects"
                  placeholder="Projects (comma-separated)"
                  disabled={saving}
                  value={personProjects}
                  onChange={(e) => setPersonProjects(e.target.value)}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
                />
                <input
                  type="text"
                  aria-label="Preferred tone"
                  placeholder="Tone (e.g. concise, formal)"
                  disabled={saving}
                  value={personTone}
                  onChange={(e) => setPersonTone(e.target.value)}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
                />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="submit"
                  className={`${css.button} ${css.primaryButton}`}
                  disabled={saving}
                  data-testid="save-person-card-btn"
                >
                  {editingPersonId ? 'Update person card' : 'Add person card'}
                </button>
                {editingPersonId ? (
                  <button type="button" className={css.button} disabled={saving} onClick={resetPersonForm}>
                    Cancel
                  </button>
                ) : null}
              </div>
            </form>
          </div>

          <hr style={{ border: 0, borderTop: '1px solid var(--hairline, #DCE5F2)', margin: 0 }} />

          {/* Project / Topic Context Cards */}
          <div>
            <div className={css.rowBetween} style={{ marginBottom: 6 }}>
              <strong style={{ fontSize: 13.5, color: 'var(--text, #102A43)' }}>
                Project / Topic Context Cards ({topics.length})
              </strong>
              <span className={css.meta}>Auto-archives after 90 days of inactivity</span>
            </div>

            {topics.length > 0 ? (
              <ul
                style={{
                  listStyle: 'none',
                  padding: 0,
                  margin: '0 0 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
                data-testid="topic-context-list"
              >
                {topics.map((card) => (
                  <li
                    key={card.id}
                    data-testid={`topic-card-${card.id}`}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 10,
                      border: '1px solid var(--hairline, #DCE5F2)',
                      background: 'var(--ground, #EEF3FA)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text, #102A43)' }}>
                        {card.title}
                      </div>
                      <div className={css.meta} style={{ marginTop: 2 }}>
                        {card.summary}
                      </div>
                      {card.keywords && card.keywords.length > 0 ? (
                        <div className={css.meta} style={{ marginTop: 3 }}>
                          Keywords: {card.keywords.join(', ')}
                        </div>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className={css.ghostButton}
                        disabled={saving}
                        data-testid={`edit-topic-${card.id}`}
                        onClick={() => startEditTopic(card)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className={`${css.ghostButton} ${css.dangerButton}`}
                        disabled={saving}
                        data-testid={`delete-topic-${card.id}`}
                        onClick={() => void handleDeleteTopic(card)}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={css.meta} style={{ margin: '0 0 10px' }}>
                No project / topic context cards yet.
              </p>
            )}

            <form
              onSubmit={(e) => void handleSaveTopic(e)}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              data-testid="topic-context-form"
            >
              <input
                type="text"
                aria-label="Topic title"
                placeholder="Project or topic title (e.g. FY2026-27 Tax Filing)"
                disabled={saving}
                value={topicTitle}
                onChange={(e) => setTopicTitle(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
              />
              <textarea
                rows={2}
                aria-label="Topic summary"
                placeholder="Brief non-PHI summary, key milestones, or routing preferences…"
                disabled={saving}
                value={topicSummary}
                onChange={(e) => setTopicSummary(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13, fontFamily: 'inherit' }}
              />
              <input
                type="text"
                aria-label="Topic keywords"
                placeholder="Keywords (optional, comma-separated, e.g. gst, audit, advance tax)"
                disabled={saving}
                value={topicKeywords}
                onChange={(e) => setTopicKeywords(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--hairline, #DCE5F2)', fontSize: 13 }}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="submit"
                  className={`${css.button} ${css.primaryButton}`}
                  disabled={saving}
                  data-testid="save-topic-card-btn"
                >
                  {editingTopicId ? 'Update topic card' : 'Add topic card'}
                </button>
                {editingTopicId ? (
                  <button type="button" className={css.button} disabled={saving} onClick={resetTopicForm}>
                    Cancel
                  </button>
                ) : null}
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  )
}
