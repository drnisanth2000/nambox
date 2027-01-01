// E1: Today screen. Shows unread left of the starting 400, waiting approvals,
// open AI budget questions (with inline answers), and "waiting: kill switch" items.
import { useRef, useState } from 'react'
import type {
  ActionProposal, ActionType, Budget, BudgetAnswer, BudgetName, BudgetQuestion, NamBoxApi, RecordView,
} from '../../api/contract'
import { ApiError } from '../../api/errors'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { Link } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Today.module.css'

export const STARTING_UNREAD = 400

const BUDGET_LABEL: Record<BudgetName, string> = {
  ordinary: 'Ordinary AI budget',
  study: 'Study AI budget',
}

const OTHER_BUDGET: Record<BudgetName, BudgetName> = {
  ordinary: 'study',
  study: 'ordinary',
}

const ACTION_LABEL: Record<ActionType, string> = {
  'browser.open': 'Open link',
  'email.send': 'Send email',
  'archive.copy': 'Copy to archive',
  'trash.move': 'Move to Trash',
  'mail.reply': 'Send reply',
  'mail.new': 'Send new mail',
  'mail.forward': 'Forward mail',
  'mail.archive': 'Archive mail',
  'mail.label_add': 'Add Gmail label',
  'mail.label_remove': 'Remove Gmail label',
  'mail.mark_read': 'Mark mail read',
  'mail.mark_unread': 'Mark mail unread',
  'mail.save_draft': 'Save draft to Gmail',
  'mail.trash': 'Move mail to Trash',
  'mail.delete_forever': 'Delete mail forever',
  'mail.unspam': 'Rescue mail from Spam',
  'mail.unsubscribe': 'Unsubscribe from sender',
  'mail.trash_batch': 'Move selected mail to Trash',
  'mail.untrash_batch': 'Restore mail from Trash',
  'pdf.file': 'File PDF',
  'file.cleanup': 'Clean up filed PDFs',
  'agent.handoff': 'Open in Agent project',
  'zoho.file_deal': 'File deal to Zoho',
  'doc.export_gdrive': 'Export document to Google Drive',
  'mcp.capture': 'Save MCP capture note',
  'mcp.task': 'Save MCP task',
  'mcp.reply_draft': 'Save MCP reply draft',
  'context.update_diff': 'Update context overlay',
  'creator.approve_production': 'Approve Creator episode production',
  'creator.publish_episode': 'Publish Creator episode & syndicate blog',
}

/** Reads every page of mail until the cursor ends, guarding against a repeated cursor. */
export async function loadAllMail(api: NamBoxApi): Promise<RecordView[]> {
  const rows: RecordView[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const page = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor })
    rows.push(...page.rows)
    cursor = page.next_cursor
    if (cursor !== null && seen.has(cursor)) throw new Error('The mail list repeated a page')
    if (cursor !== null) seen.add(cursor)
  } while (cursor)
  return rows
}

function isUnreadMail(m: RecordView): boolean {
  return !m.current.trashed && m.current.fields.unread !== false
}

function isWaitingKillSwitch(a: ActionProposal): boolean {
  return /waiting:\s*kill switch/i.test(a.rationale)
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function money(usd: number): string {
  return `$${usd.toFixed(2)}`
}

export function Today() {
  const mail = useApiData(loadAllMail, [])
  const proposals = useApiData((api) => api.listProposals(), [])
  const actions = useApiData((api) => api.listActionProposals(), [])
  const budgets = useApiData((api) => api.getBudgets(), [])
  const killSwitch = useApiData((api) => api.getKillSwitch(), [])

  const unreadLeft = mail.data ? mail.data.filter(isUnreadMail).length : null
  const contentCount = proposals.data?.length ?? 0
  const actionCount = actions.data?.length ?? 0
  const approvalsReady = proposals.data !== undefined && actions.data !== undefined
  const approvalsError = proposals.status === 'error' || actions.status === 'error'
  const waitingApprovals = contentCount + actionCount

  const switchOn = killSwitch.data?.on === true
  const killSwitchItems: ActionProposal[] = actions.data
    ? (switchOn ? actions.data : actions.data.filter(isWaitingKillSwitch))
    : []

  const openQuestions = budgets.data?.questions ?? []

  return (
    <div className={css.stack}>
      <ScreenHeader eyebrow="TODAY" title="Today" />

      <div className={css.counters}>
        <section className={css.card} aria-label="Unread mail">
          <div className={css.cardLabel}>STARTING UNREAD</div>
          {mail.status === 'error' ? (
            <p role="alert" className={css.error}>Unread mail count could not load.</p>
          ) : unreadLeft === null ? (
            <p className={css.note}>Loading unread count…</p>
          ) : (
            <>
              <div className={css.metricRow}>
                <span className={css.metric} data-testid="unread-count">{unreadLeft}</span>
                <span className={css.metricSub}>left of the starting {STARTING_UNREAD}</span>
              </div>
              <p className={css.note}>Unread mail still waiting to be sorted in NamBox.</p>
            </>
          )}
          <Link to="/inbox" className={css.link}>Open Inbox</Link>
        </section>

        <section className={css.card} aria-label="Waiting approvals">
          <div className={css.cardLabel}>WAITING APPROVALS</div>
          {approvalsError ? (
            <p role="alert" className={css.error}>Waiting approvals could not load.</p>
          ) : !approvalsReady ? (
            <p className={css.note}>Loading waiting approvals…</p>
          ) : (
            <>
              <div className={css.metricRow}>
                <span className={css.metric} data-testid="waiting-approvals-count">{waitingApprovals}</span>
                <span className={css.metricSub}>waiting on you</span>
              </div>
              <p className={css.note}>
                {plural(contentCount, 'content proposal', 'content proposals')} · {plural(actionCount, 'outside action', 'outside actions')}
              </p>
            </>
          )}
          <Link to="/approvals" className={css.link}>Review in Approvals</Link>
        </section>

        <section
          className={`${css.card} ${switchOn ? css.cardAlert : ''}`}
          aria-label="Kill switch summary"
        >
          <div className={css.cardLabel}>KILL SWITCH</div>
          {killSwitch.status === 'error' || actions.status === 'error' ? (
            <p role="alert" className={css.error}>Kill switch status could not load.</p>
          ) : killSwitch.data === undefined || actions.data === undefined ? (
            <p className={css.note}>Loading kill switch status…</p>
          ) : (
            <>
              <div className={css.metricRow}>
                <span className={css.metric} data-testid="kill-switch-waiting-count">{killSwitchItems.length}</span>
                <span className={css.metricSub}>waiting: kill switch</span>
              </div>
              <p className={css.note}>
                {switchOn
                  ? 'Kill switch is on. Outside actions stay held until you turn it off.'
                  : killSwitchItems.length > 0
                    ? 'Kill switch is off. Held actions stay in Approvals until you decide.'
                    : 'Kill switch is off. Outside actions wait only for your approval.'}
              </p>
            </>
          )}
          <Link to="/settings" className={css.link}>Manage in Settings</Link>
        </section>
      </div>

      <section className={css.section} aria-label="AI budgets">
        <div className={css.sectionHeader}>
          <h2 className={css.sectionTitle}>AI budgets</h2>
          <Link to="/settings" className={css.link}>Budget limits in Settings</Link>
        </div>

        {budgets.status === 'error' ? (
          <p role="alert" className={css.error}>AI budgets could not load.</p>
        ) : !budgets.data ? (
          <p className={css.note}>Loading AI budgets…</p>
        ) : (
          <>
            {openQuestions.length > 0 ? (
              openQuestions.map((q) => (
                <BudgetQuestionCard key={q.budget} question={q} budget={budgets.data![q.budget]} />
              ))
            ) : (
              <p className={css.note}>No budget questions waiting.</p>
            )}

            <div className={css.budgetGrid}>
              {(['ordinary', 'study'] as const).map((name) => {
                const b = budgets.data![name]
                return (
                  <div key={name} className={css.card}>
                    <div className={css.sectionHeader}>
                      <span className={css.cardLabel}>{BUDGET_LABEL[name].toUpperCase()}</span>
                      <span className={`${css.badge} ${b.paused ? css.badgeDanger : css.badgeOk}`}>
                        {b.paused ? 'Paused' : 'Running'}
                      </span>
                    </div>
                    <div className={css.meta}>
                      {money(b.spent_usd)} of {money(b.limit_usd)} spent this month
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </section>

      {switchOn || killSwitchItems.length > 0 ? (
        <section className={css.section} aria-label="Waiting on the kill switch">
          <div className={css.sectionHeader}>
            <h2 className={css.sectionTitle}>Outside actions — waiting: kill switch</h2>
            <div className={css.actionsRow}>
              <Link to="/approvals" className={css.link}>Open Approvals</Link>
              <Link to="/settings" className={css.link}>Open Settings</Link>
            </div>
          </div>

          <p className={css.note}>
            {switchOn
              ? `${plural(killSwitchItems.length, 'outside action is', 'outside actions are')} held while the kill switch is on. Turning it off never approves them automatically.`
              : `${plural(killSwitchItems.length, 'outside action was', 'outside actions were')} held while the kill switch was on. Approve or refuse them in Approvals.`}
          </p>

          {killSwitchItems.length === 0 ? (
            <p className={css.note}>No outside actions are waiting right now.</p>
          ) : (
            <ul className={css.list} aria-label="Kill switch waiting items">
              {killSwitchItems.map((item) => (
                <li key={item.id} className={css.listItem}>
                  <div>
                    <div className={css.itemTitle}>{ACTION_LABEL[item.action_type]}</div>
                    <div className={css.meta}>{item.rationale}</div>
                  </div>
                  <span className={`${css.badge} ${css.badgeDanger}`}>waiting: kill switch</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  )
}

function BudgetQuestionCard({ question, budget }: { question: BudgetQuestion; budget: Budget }) {
  const api = useApi()
  const [amount, setAmount] = useState('25')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pendingKey = useRef<{ answerKey: string; key: string } | null>(null)

  const label = BUDGET_LABEL[question.budget]
  const otherLabel = BUDGET_LABEL[OTHER_BUDGET[question.budget]]

  async function submit(answer: BudgetAnswer) {
    setBusy(true)
    setError(null)
    const answerKey = JSON.stringify(answer)
    const key = pendingKey.current?.answerKey === answerKey
      ? pendingKey.current.key
      : globalThis.crypto.randomUUID()
    pendingKey.current = { answerKey, key }
    try {
      await callWrite((k) => api.answerBudgetQuestion(question.budget, answer, k), { newKey: () => key })
      pendingKey.current = null
      setBusy(false)
    } catch (e) {
      if (e instanceof ApiError) pendingKey.current = null
      setError(e instanceof Error ? e.message : 'Your answer could not be saved.')
      setBusy(false)
    }
  }

  function handleAddFunds() {
    const parsed = Number(amount)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setError('Enter a dollar amount above zero.')
      return
    }
    void submit({ spend_more_usd: parsed })
  }

  return (
    <div className={`${css.card} ${css.cardAlert}`} data-testid={`budget-question-${question.budget}`}>
      <div className={css.sectionHeader}>
        <span className={css.cardLabel}>BUDGET QUESTION</span>
        <span className={`${css.badge} ${css.badgeDanger}`}>Paused at limit</span>
      </div>
      <div className={css.itemTitle}>{label} has reached its {money(budget.limit_usd)} limit</div>
      <p className={css.note}>
        {money(budget.spent_usd)} spent this month. Only the {label} is paused; the {otherLabel} keeps running.
      </p>
      <div className={css.actionsRow}>
        <label className={css.field}>
          Add funds (USD)
          <input
            type="number"
            min="1"
            step="1"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={busy}
            className={css.input}
          />
        </label>
        <button
          type="button"
          className={`${css.button} ${css.primary}`}
          disabled={busy}
          onClick={handleAddFunds}
        >
          Add funds
        </button>
        <button
          type="button"
          className={css.button}
          disabled={busy}
          onClick={() => void submit({ pause_until_next_month: true })}
        >
          Pause until next month
        </button>
      </div>
      {error ? <p role="alert" className={css.error}>{error}</p> : null}
    </div>
  )
}
