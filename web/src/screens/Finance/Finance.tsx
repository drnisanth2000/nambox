// W2-D3 (PR W2-5): Dedicated Left-Sidebar Finance Screen (`/finance`).
// 4 sub-tabs: Invoices & Bills · Bank Statements · Reconciliation · Learned Layouts (Imprint).
// Strictly wires to real PR W2-3 & PR W2-4 backend endpoints via shared `namboxFetch`.
// Auto-wipes all local state and invalidates in-flight fetches on logout / 401 / CF re-auth / erase / revoke (`V2-25`).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  advanceZohoDealStage,
  createZohoDeal,
  FINANCE_WIPE_EVENTS,
  FinanceApiError,
  getPdfUnlockSettings,
  listAccountingConnectors,
  listAllZohoDeals,
  listImprintRecipes,
  proposeZohoDealFiling,
  type AccountingConnectorMetadata,
  type AccountingProvider,
  type ReconciliationResult,
  type StoredImprintRecipe,
  type ZohoDealItem,
} from '../../api/finance'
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
  extractLockedFinancePlaceholder,
  extractStatementFromRecord,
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

function createIntentUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `intent-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

function dealToFinanceInvoice(deal: ZohoDealItem): FinanceInvoiceItem {
  const subtotal = Math.max(0, deal.margin.sale_amount_paise - deal.margin.gst_fees_paise)
  const rawDate = typeof deal.occurred_at === 'string' && deal.occurred_at.trim()
    ? deal.occurred_at.slice(0, 10)
    : typeof deal.updated_at === 'string' && deal.updated_at.trim()
      ? deal.updated_at.slice(0, 10)
      : ''
  const invoiceDate = rawDate === '1970-01-01' ? '' : rawDate
  const invoice = {
    vendor_name: deal.customer_name || deal.title,
    invoice_number: deal.invoice_number || 'Pending Invoice',
    invoice_date: invoiceDate,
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
    dealStage: deal.stage,
    dealPhoneContextNote: deal.phone_context_note,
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

function findMatchingExistingDeal(
  deals: readonly ZohoDealItem[],
  item: FinanceInvoiceItem,
): ZohoDealItem | undefined {
  if (item.dealRecordId) {
    const byId = deals.find((d) => d.record_id === item.dealRecordId)
    if (byId) return byId
  }
  const sourceTag = `Source: ${item.sourceRecordId ?? item.id}`
  const bySource = deals.find((d) => typeof d.phone_context_note === 'string' && d.phone_context_note.includes(sourceTag))
  if (bySource) return bySource
  const normInv = item.invoice.invoice_number.trim().toLowerCase()
  const normVendor = item.invoice.vendor_name.trim().toLowerCase()
  const normWs = item.workspace.trim().toLowerCase()
  return deals.find(
    (d) =>
      (d.invoice_number ?? '').trim().toLowerCase() === normInv
      && d.customer_name.trim().toLowerCase() === normVendor
      && (d.workspace ?? '').trim().toLowerCase() === normWs
      && d.margin.sale_amount_paise === item.invoice.grand_total_paise,
  )
}

function matchesDealItemToSourceInvoice(
  dealItem: FinanceInvoiceItem,
  sourceItem: FinanceInvoiceItem,
): boolean {
  if (sourceItem.dealRecordId && dealItem.dealRecordId === sourceItem.dealRecordId) return true
  const sourceTag = `Source: ${sourceItem.sourceRecordId ?? sourceItem.id}`
  if (typeof dealItem.dealPhoneContextNote === 'string' && dealItem.dealPhoneContextNote.includes(sourceTag)) {
    return true
  }
  return (
    dealItem.invoice.invoice_number.trim().toLowerCase() === sourceItem.invoice.invoice_number.trim().toLowerCase()
    && dealItem.invoice.vendor_name.trim().toLowerCase() === sourceItem.invoice.vendor_name.trim().toLowerCase()
    && dealItem.workspace.trim().toLowerCase() === sourceItem.workspace.trim().toLowerCase()
    && dealItem.invoice.grand_total_paise === sourceItem.invoice.grand_total_paise
  )
}

function buildMergedPhoneContextNote(
  existingNote: string | null | undefined,
  financeMeta: string,
): string {
  const trimmed = (existingNote ?? '').trim()
  if (!trimmed) return financeMeta.slice(0, 500)
  if (trimmed.includes(financeMeta)) return trimmed.slice(0, 500)
  // Strip any previous appended Finance metadata segment while preserving the owner's original note.
  const withoutPrevMeta = trimmed.replace(/\s*·\s*Connector:\s*[^]+$/, '').trim()
  if (!withoutPrevMeta || withoutPrevMeta.startsWith('Connector:')) {
    return financeMeta.slice(0, 500)
  }
  const combined = `${withoutPrevMeta} · ${financeMeta}`
  return combined.slice(0, 500)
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
  const [selectedStatementId, setSelectedStatementId] = useState<string | null>(initialTab === 'statements' ? initialRecordId : null)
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
  const authEpochRef = useRef(0)
  /** Monotonic generation counter for Imprint recipes so stale list fetches never overwrite a completed demotion. */
  const recipesGenRef = useRef(0)
  /** Per-intent idempotency keys keyed by `${item.id}:${accountCode}:${provider}` so retries reuse the exact same key. */
  const intentKeyRef = useRef<Map<string, string>>(new Map())
  /** Tracks created/in-progress Zoho deals + reached stage so retries resume cleanly without recreating deals. */
  const createdDealIdRef = useRef<Map<string, { id: string; stage: string }>>(new Map())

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

  // V2-25: Immediately wipe all local Finance state and invalidate in-flight promises on logout, 401, CF re-auth, record erase, or device revoke.
  useEffect(() => {
    const wipeState = () => {
      authEpochRef.current += 1
      recipesGenRef.current += 1
      intentKeyRef.current.clear()
      createdDealIdRef.current.clear()
      setInvoices([])
      setStatements([])
      setSelectedInvoiceId(null)
      setSelectedStatementId(null)
      setConnectors([])
      setRecipes([])
      setRecipesLoading(false)
      setRecipesUnavailable(false)
      setServerPdfUnlockEnabled(false)
      setReconResult(null)
      setBusyInvoiceId(null)
      setNotice(null)
      setError(null)
    }
    for (const ev of FINANCE_WIPE_EVENTS) {
      window.addEventListener(ev, wipeState)
    }
    return () => {
      for (const ev of FINANCE_WIPE_EVENTS) {
        window.removeEventListener(ev, wipeState)
      }
    }
  }, [])

  const loadRecipes = useCallback(async (opts: { silent401?: boolean } = {}) => {
    const epoch = authEpochRef.current
    const gen = ++recipesGenRef.current
    setRecipesLoading(true)
    try {
      const list = await listImprintRecipes({
        ...(fetchImpl ? { fetchImpl } : {}),
        silent401: opts.silent401 ?? false,
      })
      if (!mountedRef.current || authEpochRef.current !== epoch || recipesGenRef.current !== gen) return
      setRecipes(list)
      setRecipesUnavailable(false)
    } catch (err) {
      if (!mountedRef.current || authEpochRef.current !== epoch || recipesGenRef.current !== gen) return
      if (err instanceof FinanceApiError && err.isUnavailable) {
        setRecipes([])
        setRecipesUnavailable(true)
      } else {
        setRecipes([])
      }
    } finally {
      if (mountedRef.current && authEpochRef.current === epoch && recipesGenRef.current === gen) {
        setRecipesLoading(false)
      }
    }
  }, [fetchImpl])

  useEffect(() => {
    let active = true
    const epoch = authEpochRef.current
    const isFresh = () => active && mountedRef.current && authEpochRef.current === epoch
    const reqOpts = { ...(fetchImpl ? { fetchImpl } : {}), silent401: true }

    void listAccountingConnectors(reqOpts)
      .then((list) => {
        if (isFresh()) setConnectors(list)
      })
      .catch(() => {
        // Fallback connectors are built into InvoicesTab
      })

    void getPdfUnlockSettings(reqOpts)
      .then((settings) => {
        if (isFresh()) setServerPdfUnlockEnabled(Boolean(settings.allow_server_pdf_unlock))
      })
      .catch(() => {
        if (isFresh()) setServerPdfUnlockEnabled(false)
      })

    void loadRecipes({ silent401: true })

    void listAllZohoDeals(reqOpts)
      .then((deals) => {
        if (!isFresh()) return
        if (deals.length === 0) return
        const mapped = deals.map(dealToFinanceInvoice)
        setInvoices((prev) => {
          const sourceItems = prev.filter((p) => Boolean(p.sourceRecordId))
          const consumedDealIds = new Set<string>()
          const mergedSources = sourceItems.map((src) => {
            const matchedDeal = mapped.find((d) => matchesDealItemToSourceInvoice(d, src))
            if (!matchedDeal) return src
            consumedDealIds.add(matchedDeal.id)
            return {
              ...src,
              ...(matchedDeal.dealRecordId ? { dealRecordId: matchedDeal.dealRecordId } : {}),
              ...(matchedDeal.dealStage ? { dealStage: matchedDeal.dealStage } : {}),
              dealPhoneContextNote: matchedDeal.dealPhoneContextNote ?? src.dealPhoneContextNote ?? null,
              status: matchedDeal.status,
            }
          })
          const standaloneDeals = mapped.filter((d) => !consumedDealIds.has(d.id))
          const nonDealNonSource = prev.filter((p) => !p.sourceRecordId && !p.dealRecordId)
          return [...mergedSources, ...standaloneDeals, ...nonDealNonSource]
        })
      })
      .catch(() => {
        // Optional endpoint; keep synthetic/loaded items cleanly
      })

    if (initialRecordId) {
      void api.getRecord(initialRecordId)
        .then((rec) => {
          if (!isFresh()) return
          if (!rec) {
            setInvoices((prev) => prev.filter((p) => p.sourceRecordId !== initialRecordId))
            setStatements((prev) => prev.filter((p) => p.sourceRecordId !== initialRecordId))
            return
          }
          const extractedInv = extractInvoiceFromRecord(rec)
          const extractedStmt = extractStatementFromRecord(rec)

          if (extractedInv) {
            setInvoices((prev) => {
              const existingSrc = prev.find((p) => p.id === extractedInv.id)
              const matchedDealRow = prev.find(
                (p) => p.id !== extractedInv.id && Boolean(p.dealRecordId) && matchesDealItemToSourceInvoice(p, extractedInv),
              )
              const dealCarrier = matchedDealRow ?? (existingSrc?.dealRecordId ? existingSrc : null)
              const merged: FinanceInvoiceItem = dealCarrier
                ? {
                    ...extractedInv,
                    ...(dealCarrier.dealRecordId ? { dealRecordId: dealCarrier.dealRecordId } : {}),
                    ...(dealCarrier.dealStage ? { dealStage: dealCarrier.dealStage } : {}),
                    dealPhoneContextNote: dealCarrier.dealPhoneContextNote ?? null,
                    status: dealCarrier.status,
                  }
                : extractedInv
              const filtered = prev.filter(
                (p) => p.id !== extractedInv.id && (!matchedDealRow || p.id !== matchedDealRow.id),
              )
              return [merged, ...filtered]
            })
            setSelectedInvoiceId(extractedInv.id)
          } else {
            // Remove stale invoice if refreshed record is now PHI/protected or no longer eligible
            setInvoices((prev) => prev.filter((p) => p.sourceRecordId !== rec.id))
          }

          if (extractedStmt) {
            setStatements((prev) => {
              const filtered = prev.filter((p) => p.id !== extractedStmt.id)
              return [extractedStmt, ...filtered]
            })
            setSelectedStatementId(extractedStmt.id)
          } else {
            setStatements((prev) => prev.filter((p) => p.sourceRecordId !== rec.id))
          }

          // Deep-link path for unparsed password-protected finance PDFs (?action=unlock)
          if (!extractedInv && !extractedStmt) {
            const placeholder = extractLockedFinancePlaceholder(rec, initialTab)
            if (placeholder?.kind === 'invoice') {
              setInvoices((prev) => [placeholder.item, ...prev.filter((p) => p.id !== placeholder.item.id)])
              setSelectedInvoiceId(placeholder.item.id)
            } else if (placeholder?.kind === 'statement') {
              setStatements((prev) => [placeholder.item, ...prev.filter((p) => p.id !== placeholder.item.id)])
              setSelectedStatementId(placeholder.item.id)
            }
          }
        })
        .catch(() => {
          // Record not found or unavailable
        })
    }

    return () => {
      active = false
    }
  }, [api, fetchImpl, initialRecordId, initialTab, loadRecipes, refreshTick])

  // Strict workspace isolation: only include statement rows whose statement belongs to `reconWorkspace`.
  // Never re-label Company A/c rows as Personal A/c (or vice versa).
  const reconcileRows = useMemo(() => {
    const matchingStatements = statements.filter((s) => s.workspace === reconWorkspace && !s.unparsedLocked)
    if (matchingStatements.length === 0) return []
    const preferred = matchingStatements.find((s) => s.id === selectedStatementId) ?? matchingStatements[0]!
    return statementToReconcileRows(preferred.statement, preferred.workspace)
  }, [statements, reconWorkspace, selectedStatementId])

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
    if (busyInvoiceId || item.unparsedLocked) return
    if (options.provider !== 'zoho_books') {
      setError(`${options.provider === 'odoo' ? 'Odoo' : 'Tally Prime'} connector is a contract stub (501) and not yet available.`)
      return
    }
    const epoch = authEpochRef.current
    const intentSlot = `${item.id}:${options.accountCode}:${options.provider}`
    let idempotencyKey = intentKeyRef.current.get(intentSlot)
    if (!idempotencyKey) {
      idempotencyKey = createIntentUuid()
      intentKeyRef.current.set(intentSlot, idempotencyKey)
    }

    const financeMeta = `Connector: ${options.provider} · Account: ${options.accountCode} · Source: ${item.sourceRecordId ?? item.id}`

    setBusyInvoiceId(item.id)
    setError(null)
    setNotice(null)
    let targetDealId: string | null = null
    let existingPhoneNote: string | null | undefined = item.dealPhoneContextNote
    try {
      const tracked = createdDealIdRef.current.get(intentSlot)
      targetDealId = tracked?.id ?? item.dealRecordId ?? null
      let currentStage = tracked?.stage ?? item.dealStage ?? 'payment_received'

      if (!targetDealId) {
        // Dedup check before creation: if a prior create committed but response was lost (or tab reopened),
        // reuse the existing server deal instead of creating a duplicate.
        try {
          const existingDeals = await listAllZohoDeals({ ...(fetchImpl ? { fetchImpl } : {}), silent401: true })
          if (!mountedRef.current || authEpochRef.current !== epoch) return
          const existingMatch = findMatchingExistingDeal(existingDeals, item)
          if (existingMatch) {
            targetDealId = existingMatch.record_id
            currentStage = existingMatch.stage || 'payment_received'
            existingPhoneNote = existingMatch.phone_context_note
            createdDealIdRef.current.set(intentSlot, { id: targetDealId, stage: currentStage })
          }
        } catch {
          // Ignore lookup error and proceed to create path
        }
      }

      const mergedPhoneContextNote = buildMergedPhoneContextNote(existingPhoneNote, financeMeta)

      if (!targetDealId) {
        try {
          // Real server path: create canonical Zoho deal first (starts at stage 'payment_received'),
          // advance payment_received -> vendor_purchase -> cost_receipt, then call /propose-filing.
          // NEVER POST /api/v1/actions with action_type 'zoho.file_deal' (rejected with 422 on server).
          const createdDeal = await createZohoDeal(
            {
              title: `${item.invoice.vendor_name} · ${item.invoice.invoice_number}`,
              customer_name: item.invoice.vendor_name,
              sale_amount_paise: item.invoice.grand_total_paise,
              vendor_cost_paise: item.invoice.subtotal_paise,
              gst_fees_paise: item.invoice.total_tax_paise,
              invoice_number: item.invoice.invoice_number,
              po_number: item.invoice.po_number ?? null,
              phone_context_note: mergedPhoneContextNote,
              notes: item.invoice.notes || `Vendor bill (${item.invoice.vendor_name}) · Account ${options.accountCode}`,
              workspace: item.workspace,
            },
            { ...(fetchImpl ? { fetchImpl } : {}), idempotencyKey },
          )
          if (!mountedRef.current || authEpochRef.current !== epoch) return
          targetDealId = createdDeal.record_id
          currentStage = createdDeal.stage || 'payment_received'
          existingPhoneNote = createdDeal.phone_context_note ?? mergedPhoneContextNote
          createdDealIdRef.current.set(intentSlot, { id: targetDealId, stage: currentStage })
        } catch (createErr) {
          if (!mountedRef.current || authEpochRef.current !== epoch) return
          // In offline StandIn demo mode (useHttpViews === false) where /api/v1/zoho/deals is unmounted (404/501),
          // queue via StandInApi's in-memory action store (zero HTTP POST /api/v1/actions sent).
          if (!useHttpViews && createErr instanceof FinanceApiError && createErr.isUnavailable) {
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
                phone_context_note: mergedPhoneContextNote,
              },
              `Queue ${item.invoice.vendor_name} invoice #${item.invoice.invoice_number} for ${options.provider} filing approval`,
              item.sourceRecordId ?? null,
              idempotencyKey,
            )
            if (!mountedRef.current || authEpochRef.current !== epoch) return
            intentKeyRef.current.delete(intentSlot)
            setInvoices((prev) => prev.map((inv) => (inv.id === item.id ? { ...inv, status: 'queued' } : inv)))
            setNotice(
              `Queued ${item.invoice.vendor_name} (${item.invoice.invoice_number}) in Outbox for §11 approval — nothing has been posted externally.`,
            )
            notifyWrite()
            window.dispatchEvent(new CustomEvent('nambox:finance-updated'))
            onMutated?.()
            return
          }
          throw createErr
        }
      }

      const advanceNote = buildMergedPhoneContextNote(existingPhoneNote, financeMeta)
      const advanceWithRecovery = async (targetStage: 'vendor_purchase' | 'cost_receipt') => {
        try {
          const advanced = await advanceZohoDealStage(targetDealId!, targetStage, {
            ...(fetchImpl ? { fetchImpl } : {}),
            phoneContextNote: advanceNote,
          })
          if (!mountedRef.current || authEpochRef.current !== epoch) return
          currentStage = advanced.stage || targetStage
          existingPhoneNote = advanced.phone_context_note ?? advanceNote
          createdDealIdRef.current.set(intentSlot, { id: targetDealId!, stage: currentStage })
        } catch (advErr) {
          if (!mountedRef.current || authEpochRef.current !== epoch) return
          // If an earlier advance committed on the server but its response was lost, reconcile server stage and continue.
          if (advErr instanceof FinanceApiError && advErr.code === 'invalid_stage_transition') {
            const refreshedDeals = await listAllZohoDeals({ ...(fetchImpl ? { fetchImpl } : {}), silent401: true })
            if (!mountedRef.current || authEpochRef.current !== epoch) return
            const serverDeal = refreshedDeals.find((d) => d.record_id === targetDealId)
            if (serverDeal && serverDeal.stage !== currentStage) {
              currentStage = serverDeal.stage
              existingPhoneNote = serverDeal.phone_context_note
              createdDealIdRef.current.set(intentSlot, { id: targetDealId!, stage: currentStage })
              return
            }
          }
          throw advErr
        }
      }

      // Real server strictly requires stage === 'cost_receipt' before /propose-filing.
      if (currentStage === 'payment_received') {
        await advanceWithRecovery('vendor_purchase')
        if (!mountedRef.current || authEpochRef.current !== epoch) return
      }
      if (currentStage === 'vendor_purchase') {
        await advanceWithRecovery('cost_receipt')
        if (!mountedRef.current || authEpochRef.current !== epoch) return
      }

      await proposeZohoDealFiling(targetDealId, {
        ...(fetchImpl ? { fetchImpl } : {}),
        idempotencyKey,
      })
      if (!mountedRef.current || authEpochRef.current !== epoch) return

      intentKeyRef.current.delete(intentSlot)
      createdDealIdRef.current.delete(intentSlot)
      setInvoices((prev) =>
        prev.map((inv) =>
          inv.id === item.id
            ? {
                ...inv,
                dealRecordId: targetDealId!,
                dealStage: currentStage,
                dealPhoneContextNote: existingPhoneNote ?? advanceNote,
                status: 'queued',
              }
            : inv,
        ),
      )
      setNotice(
        `Queued ${item.invoice.vendor_name} (${item.invoice.invoice_number}) in Outbox for §11 approval — nothing has been posted externally.`,
      )
      notifyWrite()
      window.dispatchEvent(new CustomEvent('nambox:finance-updated'))
      onMutated?.()
    } catch (err) {
      if (!mountedRef.current || authEpochRef.current !== epoch) return
      // Reconcile already_proposed / already_approved 409s without discarding deal identity or duplicating deals.
      // Never label already_approved as 'filed' — the server requires an external filing receipt for 'approved_filed'.
      if (
        err instanceof FinanceApiError
        && err.status === 409
        && (err.code === 'already_proposed' || err.code === 'already_approved')
      ) {
        intentKeyRef.current.delete(intentSlot)
        setInvoices((prev) =>
          prev.map((inv) =>
            inv.id === item.id
              ? { ...inv, ...(targetDealId ? { dealRecordId: targetDealId } : {}), status: 'queued' }
              : inv,
          ),
        )
        setNotice(
          err.code === 'already_approved'
            ? `${item.invoice.vendor_name} (${item.invoice.invoice_number}) already has an approved proposal awaiting external filing receipt.`
            : `${item.invoice.vendor_name} (${item.invoice.invoice_number}) is already queued for §11 approval in Outbox.`,
        )
        window.dispatchEvent(new CustomEvent('nambox:finance-updated'))
        onMutated?.()
        return
      }
      // Retain createdDealIdRef across conflicts & transient errors so retries never create duplicate deals.
      if (err instanceof FinanceApiError && err.status === 409) {
        intentKeyRef.current.delete(intentSlot)
      }
      setError(err instanceof Error ? err.message : 'Could not queue accounting approval proposal.')
    } finally {
      if (mountedRef.current && authEpochRef.current === epoch) {
        setBusyInvoiceId(null)
      }
    }
  }, [api, busyInvoiceId, fetchImpl, notifyWrite, onMutated, useHttpViews])

  const handleSendStatementToReconciliation = useCallback((item: FinanceStatementItem) => {
    setSelectedStatementId(item.id)
    if (item.workspace === 'Personal A/c' || item.workspace === 'Company A/c') {
      setReconWorkspace(item.workspace)
    }
    setReconResult(null)
    setActiveTab('reconciliation')
  }, [])

  const handleRecipeUpdated = useCallback((updated: StoredImprintRecipe) => {
    // Advance generation counter and clear loading so an invalidated in-flight refresh cannot leave Refresh disabled.
    recipesGenRef.current += 1
    setRecipesLoading(false)
    setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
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
          onRefresh={() => void loadRecipes({ silent401: false })}
          onRecipeUpdated={handleRecipeUpdated}
          {...(fetchImpl ? { fetchImpl } : {})}
        />
      )}
    </div>
  )
}
