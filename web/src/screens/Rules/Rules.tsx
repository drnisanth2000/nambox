// E6: the Rules screen. Shows every sorting rule (owner and learned), and lets the owner
// create, edit, switch off/on, or delete rules with confirmation (design §4).
import { useId, useState, type FormEvent } from 'react'
import type { FacetOption, Rule, RuleInput } from '../../api/contract'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Rules.module.css'

const SOURCE_LABEL: Record<Rule['source'], string> = {
  owner: 'Your rule',
  learned: 'Learned rule',
}

const CONDITION_LABELS: { key: keyof Rule['when']; label: string }[] = [
  { key: 'sender', label: 'Sender' },
  { key: 'recipient', label: 'Recipient' },
  { key: 'subject_has', label: 'Subject contains' },
  { key: 'subject_pattern', label: 'Subject pattern' },
  { key: 'list_id', label: 'Mailing list' },
  { key: 'mail_category', label: 'Category' },
  { key: 'has_attachment', label: 'Attachment' },
]

function buildWhen(sender: string, recipient: string, subjectHas: string): RuleInput['when'] {
  const when: RuleInput['when'] = {}
  if (sender.trim()) when.sender = sender.trim()
  if (recipient.trim()) when.recipient = recipient.trim()
  if (subjectHas.trim()) when.subject_has = subjectHas.trim()
  return when
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

export function Rules() {
  const api = useApi()
  const rules = useApiData((a) => a.listRules(), [])
  const registry = useApiData((a) => a.getRegistry(), [])
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const tagOptions: FacetOption[] = [
    ...(registry.data?.facets.find((f) => f.key === 'workspace_tags')?.options ?? []),
  ].sort((a, b) => a.position - b.position)
  const labelOf = (key: string) => tagOptions.find((o) => o.key === key)?.label ?? key

  function openCreate() {
    setActionError(null)
    setEditingId(null)
    setConfirmDeleteId(null)
    setCreating(true)
  }

  function openEdit(id: string) {
    setActionError(null)
    setCreating(false)
    setConfirmDeleteId(null)
    setEditingId(id)
  }

  function askDelete(id: string) {
    setActionError(null)
    setCreating(false)
    setEditingId(null)
    setConfirmDeleteId(id)
  }

  async function handleCreate(input: RuleInput) {
    setBusy(true)
    setActionError(null)
    try {
      await callWrite((key) => api.createRule(input, key))
      setCreating(false)
    } finally {
      setBusy(false)
    }
  }

  async function handleEdit(id: string, input: RuleInput) {
    setBusy(true)
    setActionError(null)
    try {
      await callWrite((key) => api.editRule(id, input, key))
      setEditingId(null)
    } finally {
      setBusy(false)
    }
  }

  async function handleToggle(rule: Rule) {
    setBusy(true)
    setActionError(null)
    try {
      await callWrite((key) => api.editRule(rule.id, { enabled: !rule.enabled }, key))
    } catch (err) {
      setActionError(errorMessage(err, 'The rule could not be updated.'))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(id: string) {
    setBusy(true)
    setActionError(null)
    try {
      await callWrite((key) => api.removeRule(id, key))
      setConfirmDeleteId(null)
    } catch (err) {
      setActionError(errorMessage(err, 'The rule could not be deleted.'))
    } finally {
      setBusy(false)
    }
  }

  const list = rules.data ?? []

  return (
    <div>
      <ScreenHeader
        eyebrow="RULES"
        title="Rules"
        right={
          creating ? null : (
            <button type="button" className={`${css.button} ${css.primary}`} disabled={busy} onClick={openCreate}>
              New rule
            </button>
          )
        }
      />

      {creating ? (
        <RuleForm
          title="New rule"
          submitLabel="Create rule"
          tagOptions={tagOptions}
          busy={busy}
          onCancel={() => setCreating(false)}
          onSave={handleCreate}
        />
      ) : null}

      {rules.status === 'error' ? <p role="alert" className={css.error}>The rules could not load.</p> : null}
      {actionError ? <p role="alert" className={css.error}>{actionError}</p> : null}
      {rules.status === 'loading' && !rules.data ? <p className={css.note}>Loading rules…</p> : null}
      {rules.status === 'ready' && list.length === 0 ? (
        <p className={css.note}>No rules yet. Create a rule to sort incoming mail automatically.</p>
      ) : null}

      {list.length > 0 ? (
        <ul className={css.list} aria-label="Rules">
          {list.map((rule) => (
            <li key={rule.id} className={css.card}>
              {editingId === rule.id ? (
                <RuleForm
                  title="Edit rule"
                  submitLabel="Save changes"
                  initial={rule}
                  tagOptions={tagOptions}
                  busy={busy}
                  onCancel={() => setEditingId(null)}
                  onSave={(input) => handleEdit(rule.id, input)}
                />
              ) : (
                <RuleItem
                  rule={rule}
                  labelOf={labelOf}
                  busy={busy}
                  confirmingDelete={confirmDeleteId === rule.id}
                  onToggle={() => void handleToggle(rule)}
                  onEdit={() => openEdit(rule.id)}
                  onAskDelete={() => askDelete(rule.id)}
                  onConfirmDelete={() => void handleDelete(rule.id)}
                  onCancelDelete={() => setConfirmDeleteId(null)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function RuleItem({
  rule,
  labelOf,
  busy,
  confirmingDelete,
  onToggle,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  rule: Rule
  labelOf: (key: string) => string
  busy: boolean
  confirmingDelete: boolean
  onToggle: () => void
  onEdit: () => void
  onAskDelete: () => void
  onConfirmDelete: () => void
  onCancelDelete: () => void
}) {
  const conditions = CONDITION_LABELS.filter(({ key }) => {
    const val = rule.when[key]
    if (typeof val === 'boolean') return true
    return typeof val === 'string' && Boolean(val.trim())
  })

  function formatConditionValue(key: keyof Rule['when']): string {
    const val = rule.when[key]
    if (key === 'has_attachment' && typeof val === 'boolean') {
      return val ? 'Has attachment' : 'No attachment'
    }
    return String(val ?? '')
  }

  return (
    <article aria-label={rule.name}>
      <div className={css.cardHeader}>
        <h2 className={css.name}>{rule.name}</h2>
        <div className={css.badges}>
          <span className={`${css.badge} ${rule.source === 'owner' ? css.sourceOwner : ''}`}>
            {SOURCE_LABEL[rule.source]}
          </span>
          <span className={`${css.badge} ${rule.enabled ? css.statusOn : css.statusPaused}`}>
            {rule.enabled ? 'Enabled' : 'Paused'}
          </span>
        </div>
      </div>

      <div className={css.details}>
        <div className={css.conditions}>
          <span>When:</span>
          {conditions.length > 0 ? (
            conditions.map(({ key, label }) => (
              <span key={key} className={css.condition}>
                {label}: {formatConditionValue(key)}
              </span>
            ))
          ) : (
            <span>No conditions</span>
          )}
        </div>
        <div className={css.tagsRow}>
          <span>Add tags:</span>
          {rule.then.add_tags.map((tag) => (
            <span key={tag} className={css.tag}>
              {labelOf(tag)}
            </span>
          ))}
        </div>
      </div>

      <div className={css.actions}>
        {confirmingDelete ? (
          <div role="group" aria-label={`Confirm delete ${rule.name}`}>
            <span className={css.confirmPrompt}>Delete this rule?</span>
            <button type="button" className={`${css.button} ${css.danger}`} disabled={busy} onClick={onConfirmDelete}>
              Confirm delete
            </button>
            <button type="button" className={css.button} disabled={busy} onClick={onCancelDelete} style={{ marginLeft: 8 }}>
              Cancel
            </button>
          </div>
        ) : (
          <>
            <button type="button" className={css.button} disabled={busy} onClick={onToggle}>
              {rule.enabled ? 'Switch off' : 'Switch on'}
            </button>
            <button type="button" className={css.button} disabled={busy} onClick={onEdit}>
              Edit
            </button>
            <button type="button" className={css.button} disabled={busy} onClick={onAskDelete}>
              Delete
            </button>
          </>
        )}
      </div>
    </article>
  )
}

/** Shared create/edit form: validates locally first, then surfaces any API error. */
function RuleForm({
  title,
  submitLabel,
  initial,
  tagOptions,
  busy,
  onCancel,
  onSave,
}: {
  title: string
  submitLabel: string
  initial?: Rule
  tagOptions: FacetOption[]
  busy: boolean
  onCancel: () => void
  onSave: (input: RuleInput) => Promise<void>
}) {
  const uid = useId()
  const [name, setName] = useState(initial?.name ?? '')
  const [sender, setSender] = useState(initial?.when.sender ?? '')
  const [recipient, setRecipient] = useState(initial?.when.recipient ?? '')
  const [subjectHas, setSubjectHas] = useState(initial?.when.subject_has ?? '')
  const [tags, setTags] = useState<string[]>(initial?.then.add_tags ?? [])
  const [customTag, setCustomTag] = useState('')
  const [error, setError] = useState<string | null>(null)

  const extraTags = tags.filter((t) => !tagOptions.some((o) => o.key === t))
  const allOptions: FacetOption[] = [
    ...tagOptions,
    ...extraTags.map((t, i) => ({ key: t, label: t, position: tagOptions.length + i + 1 })),
  ]

  function toggleTag(key: string) {
    setTags((prev) => (prev.includes(key) ? prev.filter((t) => t !== key) : [...prev, key]))
  }

  function addCustomTag() {
    const trimmed = customTag.trim()
    if (!trimmed) return
    setTags((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]))
    setCustomTag('')
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('Give this rule a name.')
      return
    }
    const when = buildWhen(sender, recipient, subjectHas)
    if (Object.keys(when).length === 0) {
      setError('Add at least one condition (sender, recipient, or subject contains).')
      return
    }
    const pendingCustom = customTag.trim()
    const addTags = pendingCustom && !tags.includes(pendingCustom) ? [...tags, pendingCustom] : tags
    if (addTags.length === 0) {
      setError('Pick at least one workspace tag.')
      return
    }
    try {
      await onSave({ name: trimmedName, when, then: { add_tags: addTags } })
    } catch (err) {
      setError(errorMessage(err, 'The rule could not be saved.'))
    }
  }

  return (
    <form className={css.form} aria-label={title} onSubmit={(e) => void handleSubmit(e)}>
      <h2 className={css.formTitle}>{title}</h2>

      <div className={css.field}>
        <label htmlFor={`${uid}-name`}>Rule name</label>
        <input
          id={`${uid}-name`}
          type="text"
          className={css.input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Vendor bills go to Company"
        />
      </div>

      <fieldset className={css.fieldset}>
        <legend>When a mail matches</legend>
        <div className={css.conditionGrid}>
          <div className={css.field}>
            <label htmlFor={`${uid}-sender`}>Sender</label>
            <input
              id={`${uid}-sender`}
              type="text"
              className={css.input}
              value={sender}
              onChange={(e) => setSender(e.target.value)}
              placeholder="billing@vendor.example.test"
            />
          </div>
          <div className={css.field}>
            <label htmlFor={`${uid}-recipient`}>Recipient</label>
            <input
              id={`${uid}-recipient`}
              type="text"
              className={css.input}
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              placeholder="clinic@example.test"
            />
          </div>
          <div className={css.field}>
            <label htmlFor={`${uid}-subject`}>Subject contains</label>
            <input
              id={`${uid}-subject`}
              type="text"
              className={css.input}
              value={subjectHas}
              onChange={(e) => setSubjectHas(e.target.value)}
              placeholder="Invoice"
            />
          </div>
        </div>
      </fieldset>

      <fieldset className={css.fieldset}>
        <legend>Add workspace tags</legend>
        <div className={css.tagOptions}>
          {allOptions.map((o) => (
            <label key={o.key} className={css.tagCheck}>
              <input type="checkbox" checked={tags.includes(o.key)} onChange={() => toggleTag(o.key)} />
              {o.label}
            </label>
          ))}
        </div>
        <div className={css.customTagRow}>
          <div className={css.field}>
            <label htmlFor={`${uid}-custom-tag`}>Custom tag</label>
            <input
              id={`${uid}-custom-tag`}
              type="text"
              className={css.input}
              value={customTag}
              onChange={(e) => setCustomTag(e.target.value)}
              placeholder="Other workspace tag"
            />
          </div>
          <button type="button" className={css.button} disabled={busy} onClick={addCustomTag}>
            Add tag
          </button>
        </div>
      </fieldset>

      {error ? <p role="alert" className={css.error}>{error}</p> : null}

      <div className={css.actions}>
        <button type="submit" className={`${css.button} ${css.primary}`} disabled={busy}>
          {submitLabel}
        </button>
        <button type="button" className={css.button} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
