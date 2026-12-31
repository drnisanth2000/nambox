// W2-D3 (PR W2-5): Sub-Tab 2 — Bank Statements split view.
// Built for 100–300+ rows: sticky 6-way reconciliation bar (Opening, Closing, Debit, Credit, Count, Balance Eq)
// + searchable/filterable scrollable transaction table + right transient unlocked PDF preview.
import { useMemo, useState } from 'react'
import { formatPaiseInr } from '../../api/finance'
import { Icon } from '../../app/icons'
import { TransientPdfPreview } from './TransientPdfPreview'
import {
  evaluateStatementSixWay,
  type FinanceStatementItem,
} from './types'
import css from './Finance.module.css'

export interface BankStatementsTabProps {
  statements: readonly FinanceStatementItem[]
  selectedId: string | null
  onSelect: (id: string) => void
  serverPdfUnlockEnabled: boolean
  onSendToReconciliation: (item: FinanceStatementItem) => void
}

export function BankStatementsTab({
  statements,
  selectedId,
  onSelect,
  serverPdfUnlockEnabled,
  onSendToReconciliation,
}: BankStatementsTabProps) {
  const activeItem = useMemo(
    () => statements.find((s) => s.id === selectedId) ?? statements[0] ?? null,
    [statements, selectedId],
  )
  const [search, setSearch] = useState('')
  const [directionFilter, setDirectionFilter] = useState<'all' | 'debit' | 'credit'>('all')

  const sixWay = useMemo(
    () => (activeItem ? evaluateStatementSixWay(activeItem.statement) : null),
    [activeItem],
  )

  const filteredRows = useMemo(() => {
    if (!activeItem) return []
    const q = search.trim().toLowerCase()
    return activeItem.statement.rows.filter((row) => {
      if (directionFilter === 'debit' && row.debit_paise <= 0) return false
      if (directionFilter === 'credit' && row.credit_paise <= 0) return false
      if (q) {
        const hay = `${row.date} ${row.description} ${row.reference ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [activeItem, directionFilter, search])

  if (!activeItem || !sixWay) {
    return (
      <div className={css.card} data-testid="finance-statements-empty">
        <div className={css.emptyState}>
          No parsed bank statements loaded yet. Open an email with a parsed statement PDF to review rows here.
        </div>
      </div>
    )
  }

  const { statement } = activeItem

  return (
    <div data-testid="finance-statements-tab">
      {statements.length > 1 ? (
        <div className={css.docStrip} role="list" aria-label="Bank statements">
          {statements.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`${css.docChip} ${item.id === activeItem.id ? css.docChipActive : ''}`}
              onClick={() => onSelect(item.id)}
            >
              <Icon name="bank" size={13} />
              <span>{item.statement.bank_name}</span>
              {item.statement.account_mask ? <span>({item.statement.account_mask})</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      <div className={css.splitGrid}>
        <section className={css.card} aria-label="Bank statement transactions" data-testid="finance-statement-detail">
          <div className={css.headerMeta}>
            <div>
              <h2 className={css.docTitle}>
                {statement.bank_name}
                {statement.account_mask ? ` · ${statement.account_mask}` : ''}
              </h2>
              <div className={css.metaRow}>
                <span>Period: {statement.period_start} to {statement.period_end}</span>
                <span>·</span>
                <span>{activeItem.workspace}</span>
              </div>
            </div>
            <button
              type="button"
              className={css.primaryBtn}
              data-testid="finance-send-to-recon-btn"
              onClick={() => onSendToReconciliation(activeItem)}
            >
              <Icon name="scale" size={14} />
              <span>Reconcile Statement</span>
            </button>
          </div>

          <div
            className={css.stickyReconBar}
            aria-label="6-way bank statement reconciliation summary"
            data-testid="finance-statement-6way-bar"
          >
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Opening</span>
              <span className={css.kpiValue} data-testid="stmt-opening">
                {formatPaiseInr(sixWay.openingBalancePaise)}
              </span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Total Debits</span>
              <span className={css.kpiValue} data-testid="stmt-debits">
                {formatPaiseInr(sixWay.totalDebitPaise)}
              </span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Total Credits</span>
              <span className={css.kpiValue} data-testid="stmt-credits">
                {formatPaiseInr(sixWay.totalCreditPaise)}
              </span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Closing</span>
              <span className={`${css.kpiValue} ${css.kpiValueAccent}`} data-testid="stmt-closing">
                {formatPaiseInr(sixWay.closingBalancePaise)}
              </span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Rows</span>
              <span className={css.kpiValue} data-testid="stmt-row-count">
                {sixWay.rowCount} / {sixWay.declaredRowCount}
              </span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>6-Way Check</span>
              <span
                className={`${css.checkPill} ${sixWay.passed ? css.checkPass : css.checkWarn}`}
                data-testid="stmt-6way-status"
                style={{ alignSelf: 'flex-start', marginTop: 2 }}
              >
                <Icon name={sixWay.passed ? 'checkCircle' : 'alert'} size={13} />
                <span>{sixWay.passed ? '6/6 Passed' : 'Needs Review'}</span>
              </span>
            </div>
          </div>

          <div className={css.filterRow}>
            <input
              type="search"
              className={css.input}
              style={{ flex: '1 1 200px' }}
              placeholder="Filter narration, date, or UTR reference…"
              aria-label="Filter statement rows"
              data-testid="finance-statement-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label="Direction filter">
              {(['all', 'debit', 'credit'] as const).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className={`${css.secondaryBtn} ${directionFilter === dir ? css.docChipActive : ''}`}
                  onClick={() => setDirectionFilter(dir)}
                >
                  {dir === 'all' ? `All (${statement.rows.length})` : dir === 'debit' ? 'Debits' : 'Credits'}
                </button>
              ))}
            </div>
          </div>

          <div className={css.statementTableWrap} data-testid="finance-statement-table-wrap">
            <table className={css.table} aria-label="Bank statement rows">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Narration</th>
                  <th>Ref / UTR</th>
                  <th className={css.numCol}>Debit</th>
                  <th className={css.numCol}>Credit</th>
                  <th className={css.numCol}>Balance</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-3, #7488A0)' }}>
                      No transactions match your filter.
                    </td>
                  </tr>
                ) : (
                  filteredRows.map((row, idx) => (
                    <tr key={`${row.date}-${row.reference ?? idx}-${idx}`}>
                      <td style={{ whiteSpace: 'nowrap' }}>{row.date}</td>
                      <td>{row.description}</td>
                      <td style={{ whiteSpace: 'nowrap', color: 'var(--text-3, #7488A0)' }}>
                        {row.reference || '—'}
                      </td>
                      <td className={css.numCol}>
                        {row.debit_paise > 0 ? formatPaiseInr(row.debit_paise) : '—'}
                      </td>
                      <td className={css.numCol}>
                        {row.credit_paise > 0 ? formatPaiseInr(row.credit_paise) : '—'}
                      </td>
                      <td className={css.numCol}>
                        {typeof row.balance_paise === 'number' ? formatPaiseInr(row.balance_paise) : '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <TransientPdfPreview
          documentKey={activeItem.id}
          {...(activeItem.attachmentName ? { attachmentName: activeItem.attachmentName } : {})}
          passwordProtected={Boolean(activeItem.passwordProtected)}
          serverPdfUnlockEnabled={serverPdfUnlockEnabled}
          summaryLines={[
            `${statement.bank_name}${statement.account_mask ? ` (${statement.account_mask})` : ''}`,
            `${statement.rows.length} rows · Closing ${formatPaiseInr(statement.closing_balance_paise)}`,
          ]}
        />
      </div>
    </div>
  )
}
