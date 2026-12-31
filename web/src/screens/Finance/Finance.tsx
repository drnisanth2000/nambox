// W2-D3 (PR W2-5): Dedicated Left-Sidebar Finance Screen (`/finance`).
// 4 sub-tabs: Invoices & Bills · Bank Statements · Reconciliation · Learned Layouts (Imprint).
// Strictly wires to real PR W2-3 & PR W2-4 backend endpoints via shared `namboxFetch`.
// Auto-wipes all local state on logout / 401 / CF_REAUTH_EVENT (`V2-25`).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FinanceApiError,
  formatPaiseInr,
  getPdfUnlockSettings,
  listAccountingConnectors,
  listImprintRecipes,
  listZohoDeals,
  proposeZohoDealFiling,
  type AccountingConnectorMetadata,
  type AccountingProvider,
  type ReconciliationResult,
  type StoredImprintRecipe,
  type ZohoDealItem,
} from '../../api/finance'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { useApi, useNotifyWrite } from '../../app/ApiContext'
import { Icon } from '../../app/icons'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { BankStatementsTab } from './BankStatementsTab'
import { ImprintLayoutsTab } from './ImprintLayoutsTab'
import { InvoicesTab } from './InvoicesTab'
import { ReconciliationTab } from './ReconciliationTab'
import {
  buildSyntheticInvoices,
  buildSyntheticStatement,
  evaluateInvoiceChecks,
  extractInvoiceFromRecord,
  statementToReconcileRows,
  type FinanceInvoiceItem,
  type FinanceStatementItem,
  type FinanceTabKey,
} from './types'
import css from './Finance.module.css'

export interface FinanceProps {
  initialTab?: FinanceTabKey
  initialRecordId?: string | null
  initialAction?: string | null
  useHttpViews?: boolean
  refreshTick?: number
  onMutated?: () => void
  fetchImpl?: typeof globalThis.fetch
}

function dealToFinanceInvoice(deal: ZohoDealItem): FinanceInvoiceItem {
  const subtotal = Math.max(0, deal.margin.sale_amount_paise - deal.margin.gst_fees_paise)
  const invoice = {
    vendor_name: deal.customer_name || deal.title,
    invoice_number: deal.invoice_number || `DEAL-${deal.record_id.slice(0, 8)}`,
    invoice_date: (deal.updated_at ?? '2026-12-14').slice(0, 10),
    po_number: deal.po_number,
    currency: 'INR' as const,
    line_items: [
      {
        description: deal.title || 'Accounting Deal Item',
        quantity: 1,
        unit_price_paise: subtotal,
        discount_paise: 0,
        line_net_paise: subtotal,
        tax_paise: deal.margin.gst_fees_paise,
      },
    ],
    subtotal_paise: subtotal,
    total_tax_paise: deal.margin.gst_fees_paise,
    grand_total_paise: deal.margin.sale_amount_paise,
    notes: deal.notes || null,
  }
  return {
    id: deal.record_id,
    dealRecordId: deal.record_id,
    workspace: deal.workspace || 'Company A/c',
    status:
      deal.zoho_filing_state === 'approved_filed'
        ? 'filed'
        : deal.zoho_filing_state === 'pending_approval'
          ? 'queued'
          : 'unposted',
    invoice,
    defaultAccountCode: '5010',
    checks: evaluateInvoiceChecks(invoice),
  }
}

export function Finance({
  initialTab = 'invoices',
  initialRecordId = null,
  initialAction = null,
  useHttpViews = false,
  refreshTick = 0,
  onMutated,
  fetchImpl,
}: FinanceProps = {}) {
  const api = useApi()
  const notifyWrite = useNotifyWrite()
  const [activeTab, setActiveTab] = useState<FinanceTabKey>(initialTab)
  const [invoices, setInvoices] = useState<FinanceInvoiceItem[]>(() => (useHttpViews ? [] : buildSyntheticInvoices()))
  const [statements, setStatements] = useState<FinanceStatementItem[]>(() => (useHttpViews ? [] : [buildSyntheticStatement(120)]))
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(initialRecordId)
  const [selectedStatementId, setSelectedStatementId] = useState<string | null>(null)
  const [connectors, setConnectors] = useState<AccountingConnectorMetadata[]>([])
  const [recipes, setRecipes] = useState<StoredImprintRecipe[]>([])
  const [recipesLoading, setRecipesLoading] = useState(false)
  const [recipesUnavailable, setRecipesUnavailable] = useState(false)
  const [serverPdfUnlockEnabled, setServerPdfUnlockEnabled] = useState(false)
  const [reconWorkspace, setReconWorkspace] = useState<string>('Company A/c')
  const [reconFy, setReconFy] = useState<string>('FY2026-27')
  const [reconResult, setReconResult] = useState<ReconciliationResult | null>(null)
  const [busyInvoiceId, setBusyInvoiceId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(() =>
    initialAction === 'unlock'
      ? 'Password-protected PDF selected — unlock via Mac Helper or load an unlocked local copy in the preview pane.'
      : null,
  )
  const [error, setError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Sync tab when deep-linked from Inbox Right Panel
  useEffect(() => {
    if (initialTab) setActiveTab(initialTab)
  }, [initialTab])

  // V2-25: Immediately wipe all local Finance state on logout, 401, or CF Access re-auth expiry.
  useEffect(() => {
    const wipeState = () => {
      setInvoices([])
      setStatements([])
      setSelectedInvoiceId(null)
      setSelectedStatementId(null)
      setConnectors([])
      setRecipes([])
      setReconResult(null)
      setNotice(null)
      setError(null)
    }
    window.addEventListener('nambox:logout', wipeState)
    window.addEventListener('nambox:unauthorized', wipeState)
    window.addEventListener(CF_REAUTH_EVENT, wipeState)
    return () => {
      window.removeEventListener('nambox:logout', wipeState)
      window.removeEventListener('nambox:unauthorized', wipeState)
      window.removeEventListener(CF_REAUTH_EVENT, wipeState)
    }
  }, [])

  const loadRecipes = useCallback(async () => {
    setRecipesLoading(true)
    try {
      const list = await listImprintRecipes({ ...(fetchImpl ? { fetchImpl } : {}), silent401: true })
      if (!mountedRef.current) return
      setRecipes(list)
      setRecipesUnavailable(false)
    } catch (err) {
      if (!mountedRef.current) return
      if (err instanceof FinanceApiError && err.isUnavailable) {
        setRecipes([])
        setRecipesUnavailable(true)
      } else {
        setRecipes([])
      }
    } finally {
      if (mountedRef.current) setRecipesLoading(false)
    }
  }, [fetchImpl])

  useEffect(() => {
    let active = true
    const reqOpts = { ...(fetchImpl ? { fetchImpl } : {}), silent401: true }

    void listAccountingConnectors(reqOpts)
      .then((list) => {
        if (active) setConnectors(list)
      })
      .catch(() => {
        // Fallback connectors are built into InvoicesTab
      })

    void getPdfUnlockSettings(reqOpts)
      .then((settings) => {
        if (active) setServerPdfUnlockEnabled(Boolean(settings.allow_server_pdf_unlock))
      })
      .catch(() => {
        if (active) setServerPdfUnlockEnabled(false)
      })

    void loadRecipes()

    void listZohoDeals({ limit: 50 }, reqOpts)
      .then((res) => {
        if (!active || res.deals.length === 0) return
        const mapped = res.deals.map(dealToFinanceInvoice)
        setInvoices((prev) => {
          const existingIds = new Set(prev.map((p) => p.id))
          const merged = [...mapped, ...prev.filter((p) => !mapped.some((m) => m.id === p.id))]
          return existingIds.size === 0 ? mapped : merged
        })
      })
      .catch(() => {
        // Optional endpoint; keep synthetic/loaded items cleanly
      })

    if (initialRecordId) {
      void api.getRecord(initialRecordId)
        .then((rec) => {
          if (!active || !rec) return
          const extracted = extractInvoiceFromRecord(rec)
          if (extracted) {
            setInvoices((prev) => {
              if (prev.some((p) => p.id === extracted.id)) return prev
              return [extracted, ...prev]
            })
            setSelectedInvoiceId(extracted.id)
          }
        })
        .catch(() => {
          // Record not found or unavailable
        })
    }

    return () => {
      active = false
    }
  }, [api, fetchImpl, initialRecordId, loadRecipes, refreshTick])

  const activeStatement = useMemo(
    () => statements.find((s) => s.id === selectedStatementId) ?? statements[0] ?? null,
    [statements, selectedStatementId],
  )

  const reconcileRows = useMemo(
    () => (activeStatement ? statementToReconcileRows(activeStatement.statement, reconWorkspace) : []),
    [activeStatement, reconWorkspace],
  )

  const unpostedInvoicesCount = useMemo(
    () => invoices.filter((i) => i.status === 'unposted').length,
    [invoices],
  )
  const unreconciledStatementsCount = useMemo(
    () => statements.filter((s) => s.status === 'unreconciled').length,
    [statements],
  )

  const handleApproveAndQueue = useCallback(async (
    item: FinanceInvoiceItem,
    options: { accountCode: string; provider: AccountingProvider },
  ) => {
    if (busyInvoiceId) return
    setBusyInvoiceId(item.id)
    setError(null)
    setNotice(null)
    try {
      const idempotencyKey = `finance-queue-${item.id}-${options.provider}-${Date.now()}`
      if (item.dealRecordId) {
        await proposeZohoDealFiling(item.dealRecordId, {
          ...(fetchImpl ? { fetchImpl } : {}),
          idempotencyKey,
        })
      } else {
        // Strictly §11 proposal-only — zero silent external writes, zero AI calls in approval path.
        await api.createActionProposal(
          'zoho.file_deal',
          {
            deal_record_id: item.sourceRecordId ?? item.id,
            deal_title: `${item.invoice.vendor_name} · ${item.invoice.invoice_number}`,
            customer_name: item.invoice.vendor_name,
            sale_amount_paise: item.invoice.grand_total_paise,
            vendor_cost_paise: item.invoice.subtotal_paise,
            gst_fees_paise: item.invoice.total_tax_paise,
            net_margin_paise: 0,
            currency: 'INR',
            invoice_number: item.invoice.invoice_number,
            ...(item.invoice.po_number ? { po_number: item.invoice.po_number } : {}),
            phone_context_note: `Connector: ${options.provider} · Account: ${options.accountCode}`,
          },
          `Queue ${item.invoice.vendor_name} invoice #${item.invoice.invoice_number} (${formatPaiseInr(item.invoice.grand_total_paise)}) for ${options.provider} filing approval`,
          item.sourceRecordId ?? null,
          idempotencyKey,
        )
      }
      if (!mountedRef.current) return
      setInvoices((prev) => prev.map((inv) => (inv.id === item.id ? { ...inv, status: 'queued' } : inv)))
      setNotice(
        `Queued ${item.invoice.vendor_name} (${item.invoice.invoice_number}) in Outbox for §11 approval — nothing has been posted externally.`,
      )
      notifyWrite()
      window.dispatchEvent(new CustomEvent('nambox:finance-updated'))
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Could not queue accounting approval proposal.')
    } finally {
      if (mountedRef.current) setBusyInvoiceId(null)
    }
  }, [api, busyInvoiceId, fetchImpl, notifyWrite, onMutated])

  const handleSendStatementToReconciliation = useCallback((item: FinanceStatementItem) => {
    setSelectedStatementId(item.id)
    if (item.workspace === 'Personal A/c' || item.workspace === 'Company A/c') {
      setReconWorkspace(item.workspace)
    }
    setReconResult(null)
    setActiveTab('reconciliation')
  }, [])

  return (
    <div className={css.root} data-testid="finance-screen">
      <div className={css.topBar}>
        <div>
          <ScreenHeader eyebrow="FINANCE & ACCOUNTING" title="Finance" />
          <p className={css.subtitle}>
            Review parsed invoices and bank statements side-by-side, reconcile isolated accounts, and manage learned Imprint PDF layouts.
          </p>
        </div>
      </div>

      {notice ? (
        <div role="status" className={css.notice} data-testid="finance-notice">
          <span>{notice}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className={css.errorBanner} data-testid="finance-error">
          <span>{error}</span>
          <button type="button" className={css.secondaryBtn} onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className={css.tabBar} role="tablist" aria-label="Finance tabs">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'invoices'}
          className={`${css.tabBtn} ${activeTab === 'invoices' ? css.tabBtnActive : ''}`}
          data-testid="finance-tab-invoices"
          onClick={() => setActiveTab('invoices')}
        >
          <Icon name="file" size={14} />
          <span>Invoices &amp; Bills</span>
          <span className={css.tabCount}>{unpostedInvoicesCount}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'statements'}
          className={`${css.tabBtn} ${activeTab === 'statements' ? css.tabBtnActive : ''}`}
          data-testid="finance-tab-statements"
          onClick={() => setActiveTab('statements')}
        >
          <Icon name="bank" size={14} />
          <span>Bank Statements</span>
          <span className={css.tabCount}>{unreconciledStatementsCount}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reconciliation'}
          className={`${css.tabBtn} ${activeTab === 'reconciliation' ? css.tabBtnActive : ''}`}
          data-testid="finance-tab-reconciliation"
          onClick={() => setActiveTab('reconciliation')}
        >
          <Icon name="scale" size={14} />
          <span>Reconciliation</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'imprint'}
          className={`${css.tabBtn} ${activeTab === 'imprint' ? css.tabBtnActive : ''}`}
          data-testid="finance-tab-imprint"
          onClick={() => setActiveTab('imprint')}
        >
          <Icon name="layers" size={14} />
          <span>Learned Layouts (Imprint)</span>
          <span className={css.tabCount}>{recipes.length}</span>
        </button>
      </div>

      {activeTab === 'invoices' ? (
        <InvoicesTab
          invoices={invoices}
          selectedId={selectedInvoiceId}
          onSelect={setSelectedInvoiceId}
          connectors={connectors}
          serverPdfUnlockEnabled={serverPdfUnlockEnabled}
          busyId={busyInvoiceId}
          onApproveAndQueue={handleApproveAndQueue}
        />
      ) : activeTab === 'statements' ? (
        <BankStatementsTab
          statements={statements}
          selectedId={selectedStatementId}
          onSelect={setSelectedStatementId}
          serverPdfUnlockEnabled={serverPdfUnlockEnabled}
          onSendToReconciliation={handleSendStatementToReconciliation}
        />
      ) : activeTab === 'reconciliation' ? (
        <ReconciliationTab
          workspace={reconWorkspace}
          fy={reconFy}
          onChangeWorkspace={setReconWorkspace}
          onChangeFy={setReconFy}
          statementRows={reconcileRows}
          result={reconResult}
          onResult={setReconResult}
          {...(fetchImpl ? { fetchImpl } : {})}
        />
      ) : (
        <ImprintLayoutsTab
          recipes={recipes}
          loading={recipesLoading}
          unavailable={recipesUnavailable}
          onRefresh={() => void loadRecipes()}
          onRecipeUpdated={(updated) => {
            setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
          }}
          {...(fetchImpl ? { fetchImpl } : {})}
        />
      )}
    </div>
  )
}
