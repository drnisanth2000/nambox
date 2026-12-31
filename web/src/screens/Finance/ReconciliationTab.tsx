// W2-D3 (PR W2-5): Sub-Tab 3 — Reconciliation & CA FY Export.
// Wired strictly to PR W2-3 (`POST /api/v1/finance/reconcile` & `GET /api/v1/finance/ca-export`).
// Enforces strict Personal A/c vs Company A/c workspace isolation, independent reconSeqRef/exportSeqRef
// race guards, statement-row signature invalidation, truncated-scan warning, and V2-25 wipe guards.
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  downloadCaExportZip,
  FINANCE_WIPE_EVENTS,
  FinanceApiError,
  formatPaiseInr,
  runBankReconciliation,
  type BankStatementReconcileRowInput,
  type ReconciliationResult,
} from '../../api/finance'
import { Icon } from '../../app/icons'
import {
  INDIA_FY_OPTIONS,
  ISOLATED_WORKSPACES,
} from './types'
import css from './Finance.module.css'

export interface ReconciliationTabProps {
  workspace: string
  fy: string
  onChangeWorkspace: (ws: string) => void
  onChangeFy: (fy: string) => void
  statementRows: readonly BankStatementReconcileRowInput[]
  result: ReconciliationResult | null
  onResult: (res: ReconciliationResult | null) => void
  fetchImpl?: typeof globalThis.fetch
}

type ReconSubTab = 'matched' | 'missing_receipt' | 'unexplained_debit'

export function ReconciliationTab({
  workspace,
  fy,
  onChangeWorkspace,
  onChangeFy,
  statementRows,
  result,
  onResult,
  fetchImpl,
}: ReconciliationTabProps) {
  const [subTab, setSubTab] = useState<ReconSubTab>('matched')
  const [running, setRunning] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [unavailableMsg, setUnavailableMsg] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const reconSeqRef = useRef(0)
  const exportSeqRef = useRef(0)
  const authEpochRef = useRef(0)

  // Strictly keep only rows belonging to the active workspace — never re-label another workspace's rows.
  const isolatedRows = useMemo(
    () => statementRows.filter((row) => row.workspace === workspace),
    [statementRows, workspace],
  )

  const rowsSignature = useMemo(() => {
    if (isolatedRows.length === 0) return 'empty'
    const first = isolatedRows[0]!
    const last = isolatedRows[isolatedRows.length - 1]!
    return `${isolatedRows.length}:${first.row_id}:${first.amount_paise}:${last.row_id}:${last.amount_paise}`
  }, [isolatedRows])

  const prevRowsSigRef = useRef(rowsSignature)

  // Invalidate any in-flight reconciliation when the underlying statement rows change (e.g. delayed deep-link load).
  useEffect(() => {
    if (prevRowsSigRef.current !== rowsSignature) {
      prevRowsSigRef.current = rowsSignature
      reconSeqRef.current += 1
      setRunning(false)
      onResult(null)
    }
  }, [rowsSignature, onResult])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reconSeqRef.current += 1
      exportSeqRef.current += 1
    }
  }, [])

  // V2-25: Invalidate in-flight runs and wipe local status immediately on logout / 401 / CF re-auth / erase / revoke.
  useEffect(() => {
    const onAuthWipe = () => {
      authEpochRef.current += 1
      reconSeqRef.current += 1
      exportSeqRef.current += 1
      setRunning(false)
      setExporting(false)
      setNotice(null)
      setError(null)
      setUnavailableMsg(null)
      onResult(null)
    }
    for (const ev of FINANCE_WIPE_EVENTS) {
      window.addEventListener(ev, onAuthWipe)
    }
    return () => {
      for (const ev of FINANCE_WIPE_EVENTS) {
        window.removeEventListener(ev, onAuthWipe)
      }
    }
  }, [onResult])

  const handleWorkspaceSwitch = (nextWs: string) => {
    reconSeqRef.current += 1
    exportSeqRef.current += 1
    setRunning(false)
    setExporting(false)
    onChangeWorkspace(nextWs)
    // Strict workspace isolation: clear prior workspace's reconciliation result immediately.
    onResult(null)
    setNotice(null)
    setError(null)
    setUnavailableMsg(null)
  }

  const handleFySwitch = (nextFy: string) => {
    reconSeqRef.current += 1
    exportSeqRef.current += 1
    setRunning(false)
    setExporting(false)
    onChangeFy(nextFy)
    onResult(null)
    setNotice(null)
    setError(null)
    setUnavailableMsg(null)
  }

  const handleRunReconciliation = async () => {
    if (running) return
    const seq = ++reconSeqRef.current
    const epoch = authEpochRef.current
    setRunning(true)
    setError(null)
    setNotice(null)
    setUnavailableMsg(null)
    try {
      const res = await runBankReconciliation(
        {
          workspace,
          fy,
          statement_rows: [...isolatedRows],
        },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current || reconSeqRef.current !== seq || authEpochRef.current !== epoch) return
      onResult(res)
      setNotice(
        `Reconciled ${res.summary.statement_row_count} rows for ${res.summary.workspace} (${res.summary.fy ?? fy}): `
        + `${res.summary.matched_count} matched, ${res.summary.missing_receipt_count} missing receipt, `
        + `${res.summary.unexplained_debit_count} unexplained debit.`,
      )
    } catch (err) {
      if (!mountedRef.current || reconSeqRef.current !== seq || authEpochRef.current !== epoch) return
      if (err instanceof FinanceApiError && err.isUnavailable) {
        setUnavailableMsg('Bank reconciliation service is not configured on this server yet.')
        onResult(null)
      } else {
        setError(err instanceof Error ? err.message : 'Could not run bank reconciliation.')
      }
    } finally {
      if (mountedRef.current && reconSeqRef.current === seq && authEpochRef.current === epoch) {
        setRunning(false)
      }
    }
  }

  const handleDownloadCaZip = async () => {
    if (exporting) return
    const seq = ++exportSeqRef.current
    const epoch = authEpochRef.current
    setExporting(true)
    setError(null)
    setNotice(null)
    setUnavailableMsg(null)
    try {
      const { blob, filename } = await downloadCaExportZip(
        { fy, workspace },
        { ...(fetchImpl ? { fetchImpl } : {}) },
      )
      if (!mountedRef.current || exportSeqRef.current !== seq || authEpochRef.current !== epoch) return
      if (typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob)
        try {
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = filename
          anchor.style.display = 'none'
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
        } finally {
          if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(url)
          }
        }
      }
      setNotice(`Downloaded CA Export Pack: ${filename}`)
    } catch (err) {
      if (!mountedRef.current || exportSeqRef.current !== seq || authEpochRef.current !== epoch) return
      if (err instanceof FinanceApiError && err.isUnavailable) {
        setUnavailableMsg('CA FY Zip/CSV export is not configured on this server yet.')
      } else {
        setError(err instanceof Error ? err.message : 'Could not download CA FY export pack.')
      }
    } finally {
      if (mountedRef.current && exportSeqRef.current === seq && authEpochRef.current === epoch) {
        setExporting(false)
      }
    }
  }

  const matchedCount = result?.matched.length ?? 0
  const missingCount = result?.missing_receipt.length ?? 0
  const unexplainedCount = result?.unexplained_debit.length ?? 0

  return (
    <div className={css.card} data-testid="finance-reconciliation-tab">
      <div className={css.workspaceIsolateBar}>
        <div className={css.workspaceControls}>
          <div className={css.field}>
            <label htmlFor="recon-workspace-select" className={css.fieldLabel}>
              Workspace (strictly isolated)
            </label>
            <select
              id="recon-workspace-select"
              className={css.select}
              data-testid="recon-workspace-select"
              value={workspace}
              onChange={(e) => handleWorkspaceSwitch(e.target.value)}
            >
              {ISOLATED_WORKSPACES.map((ws) => (
                <option key={ws} value={ws}>
                  {ws}
                </option>
              ))}
            </select>
          </div>

          <div className={css.field}>
            <label htmlFor="recon-fy-select" className={css.fieldLabel}>
              India Financial Year
            </label>
            <select
              id="recon-fy-select"
              className={css.select}
              data-testid="recon-fy-select"
              value={fy}
              onChange={(e) => handleFySwitch(e.target.value)}
            >
              {INDIA_FY_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </div>

          <span className={css.isolationPill} data-testid="recon-isolation-pill">
            <Icon name="shield" size={13} />
            <span>{workspace} only · never mixed</span>
          </span>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={css.primaryBtn}
            data-testid="recon-run-btn"
            disabled={running}
            onClick={() => void handleRunReconciliation()}
          >
            <Icon name="scale" size={14} />
            <span>{running ? 'Reconciling…' : 'Run Reconciliation'}</span>
          </button>
          <button
            type="button"
            className={css.secondaryBtn}
            data-testid="recon-ca-export-btn"
            disabled={exporting}
            onClick={() => void handleDownloadCaZip()}
          >
            <Icon name="download" size={14} />
            <span>{exporting ? 'Exporting…' : 'CA FY Zip/CSV Export'}</span>
          </button>
        </div>
      </div>

      {notice ? (
        <div role="status" className={css.notice} style={{ marginBottom: 12 }} data-testid="recon-notice">
          <span>{notice}</span>
        </div>
      ) : null}

      {result?.summary.truncated ? (
        <div role="alert" className={css.errorBanner} style={{ marginBottom: 12 }} data-testid="recon-truncated-warning">
          <span>
            Incomplete results: the server scanned the first 50,000 canonical records and truncated the remainder. Some receipts may appear as missing — narrow the Financial Year or workspace before finalizing.
          </span>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className={css.errorBanner} style={{ marginBottom: 12 }} data-testid="recon-error">
          <span>{error}</span>
        </div>
      ) : null}

      {unavailableMsg ? (
        <div className={css.emptyState} data-testid="recon-unavailable">
          {unavailableMsg}
        </div>
      ) : (
        <>
          <div className={css.subTabRow} role="tablist" aria-label="Reconciliation categories">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'matched'}
              className={`${css.tabBtn} ${subTab === 'matched' ? css.tabBtnActive : ''}`}
              data-testid="recon-subtab-matched"
              onClick={() => setSubTab('matched')}
            >
              <Icon name="checkCircle" size={14} />
              <span>Matched</span>
              <span className={css.tabCount}>{matchedCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'missing_receipt'}
              className={`${css.tabBtn} ${subTab === 'missing_receipt' ? css.tabBtnActive : ''}`}
              data-testid="recon-subtab-missing"
              onClick={() => setSubTab('missing_receipt')}
            >
              <Icon name="file" size={14} />
              <span>Missing Receipt</span>
              <span className={css.tabCount}>{missingCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'unexplained_debit'}
              className={`${css.tabBtn} ${subTab === 'unexplained_debit' ? css.tabBtnActive : ''}`}
              data-testid="recon-subtab-unexplained"
              onClick={() => setSubTab('unexplained_debit')}
            >
              <Icon name="alert" size={14} />
              <span>Unexplained Debit</span>
              <span className={css.tabCount}>{unexplainedCount}</span>
            </button>
          </div>

          {!result ? (
            <div className={css.emptyState} data-testid="recon-empty">
              Select <strong>Personal A/c</strong> or <strong>Company A/c</strong> and an India FY, then click{' '}
              <strong>Run Reconciliation</strong> to match statement rows ({isolatedRows.length} loaded) against recorded bills and UPI entries, or download the CA FY Zip/CSV pack directly.
            </div>
          ) : subTab === 'matched' ? (
            <div className={css.tableWrap} data-testid="recon-matched-table">
              <table className={css.table} aria-label="Matched transactions">
                <thead>
                  <tr>
                    <th>Statement Date</th>
                    <th>Narration</th>
                    <th>Matched Record</th>
                    <th className={css.numCol}>Amount</th>
                    <th className={css.numCol}>Date Diff</th>
                  </tr>
                </thead>
                <tbody>
                  {result.matched.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-3, #7488A0)' }}>
                        No matched transactions in this run.
                      </td>
                    </tr>
                  ) : (
                    result.matched.map((item) => (
                      <tr key={item.statement_row.row_id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{item.statement_row.date}</td>
                        <td>{item.statement_row.description}</td>
                        <td>
                          <strong>{item.recorded.counterparty || item.recorded.title}</strong>
                          <div style={{ fontSize: 11.5, color: 'var(--text-3, #7488A0)' }}>{item.reason}</div>
                        </td>
                        <td className={css.numCol}>{formatPaiseInr(item.statement_row.amount_paise)}</td>
                        <td className={css.numCol}>{item.date_diff_days}d</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : subTab === 'missing_receipt' ? (
            <div className={css.tableWrap} data-testid="recon-missing-table">
              <table className={css.table} aria-label="Missing receipt items">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Narration</th>
                    <th>Reference</th>
                    <th className={css.numCol}>Amount</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {result.missing_receipt.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-3, #7488A0)' }}>
                        No missing receipts found.
                      </td>
                    </tr>
                  ) : (
                    result.missing_receipt.map((item) => (
                      <tr key={item.statement_row.row_id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{item.statement_row.date}</td>
                        <td>{item.statement_row.description}</td>
                        <td>{item.statement_row.reference_no || '—'}</td>
                        <td className={css.numCol}>{formatPaiseInr(item.statement_row.amount_paise)}</td>
                        <td>{item.reason}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className={css.tableWrap} data-testid="recon-unexplained-table">
              <table className={css.table} aria-label="Unexplained debit items">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Narration</th>
                    <th>Reference</th>
                    <th className={css.numCol}>Amount</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {result.unexplained_debit.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-3, #7488A0)' }}>
                        No unexplained debits above threshold.
                      </td>
                    </tr>
                  ) : (
                    result.unexplained_debit.map((item) => (
                      <tr key={item.statement_row.row_id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{item.statement_row.date}</td>
                        <td>{item.statement_row.description}</td>
                        <td>{item.statement_row.reference_no || '—'}</td>
                        <td className={css.numCol}>{formatPaiseInr(item.statement_row.amount_paise)}</td>
                        <td>{item.reason}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}
