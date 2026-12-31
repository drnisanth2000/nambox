// W2-D3 (PR W2-5): Sub-Tab 1 — Invoices & Bills split view.
// Left: scrollable line items, GST split, category/account dropdown, reconciliation checks (SVG only),
// target connector selector (Zoho Books | Odoo | Tally [later]), Approve & Queue (§11 proposal only).
// Right: transient unlocked PDF preview panel.
import { useMemo, useState } from 'react'
import {
  formatPaiseInr,
  type AccountingConnectorMetadata,
  type AccountingProvider,
} from '../../api/finance'
import { Icon } from '../../app/icons'
import { TransientPdfPreview } from './TransientPdfPreview'
import {
  ACCOUNTING_CATEGORIES,
  type FinanceInvoiceItem,
} from './types'
import css from './Finance.module.css'

export interface InvoicesTabProps {
  invoices: readonly FinanceInvoiceItem[]
  selectedId: string | null
  onSelect: (id: string) => void
  connectors: readonly AccountingConnectorMetadata[]
  serverPdfUnlockEnabled: boolean
  busyId: string | null
  onApproveAndQueue: (
    item: FinanceInvoiceItem,
    options: { accountCode: string; provider: AccountingProvider },
  ) => void | Promise<void>
}

const DEFAULT_CONNECTORS: readonly AccountingConnectorMetadata[] = [
  { provider: 'zoho_books', display_name: 'Zoho Books', status: 'ready', supports_approval_flow: true },
  { provider: 'odoo', display_name: 'Odoo', status: 'stub', supports_approval_flow: false },
  { provider: 'tally_prime', display_name: 'Tally Prime (later)', status: 'stub', supports_approval_flow: false },
]

export function InvoicesTab({
  invoices,
  selectedId,
  onSelect,
  connectors,
  serverPdfUnlockEnabled,
  busyId,
  onApproveAndQueue,
}: InvoicesTabProps) {
  const effectiveConnectors = connectors.length > 0 ? connectors : DEFAULT_CONNECTORS
  const activeItem = useMemo(
    () => invoices.find((inv) => inv.id === selectedId) ?? invoices[0] ?? null,
    [invoices, selectedId],
  )

  const [accountByDoc, setAccountByDoc] = useState<Record<string, string>>({})
  const [selectedProvider, setSelectedProvider] = useState<AccountingProvider>('zoho_books')

  if (!activeItem) {
    return (
      <div className={css.card} data-testid="finance-invoices-empty">
        <div className={css.emptyState}>
          No parsed invoices or bills waiting for review yet. Open an email with a parsed invoice attachment to review it here.
        </div>
      </div>
    )
  }

  const { invoice } = activeItem
  const selectedAccount = accountByDoc[activeItem.id] ?? activeItem.defaultAccountCode
  const selectedConnector = effectiveConnectors.find((c) => c.provider === selectedProvider)
  const isStubConnector = selectedConnector?.status === 'stub'
  const isBusy = busyId === activeItem.id
  const allChecksPassed = activeItem.checks.every((c) => c.passed)
  const isLockedUnparsed = Boolean(activeItem.unparsedLocked)
  const accountLockedByStage = Boolean(activeItem.dealRecordId && activeItem.dealStage === 'cost_receipt')

  return (
    <div data-testid="finance-invoices-tab">
      <div className={css.docStrip} role="list" aria-label="Pending invoices">
        {invoices.map((item) => {
          const isActive = item.id === activeItem.id
          return (
            <button
              key={item.id}
              type="button"
              className={`${css.docChip} ${isActive ? css.docChipActive : ''}`}
              data-testid={`finance-invoice-chip-${item.id}`}
              onClick={() => onSelect(item.id)}
            >
              <Icon name={item.passwordProtected ? 'lock' : 'file'} size={13} />
              <span>{item.invoice.vendor_name}</span>
              <span>·</span>
              <span>{item.unparsedLocked ? 'Locked PDF' : formatPaiseInr(item.invoice.grand_total_paise)}</span>
              {item.status === 'queued' ? (
                <span className={`${css.statusPill} ${css.statusActive}`}>Queued</span>
              ) : null}
            </button>
          )
        })}
      </div>

      <div className={css.splitGrid}>
        <section className={css.card} aria-label="Invoice review details" data-testid="finance-invoice-detail">
          <div className={css.headerMeta}>
            <div>
              <h2 className={css.docTitle}>{invoice.vendor_name}</h2>
              <div className={css.metaRow}>
                <span>Inv #{invoice.invoice_number}</span>
                <span>·</span>
                <span>Date: {invoice.invoice_date || 'Unknown date'}</span>
                {invoice.vendor_gstin ? (
                  <>
                    <span>·</span>
                    <span>GSTIN: {invoice.vendor_gstin}</span>
                  </>
                ) : null}
                <span>·</span>
                <span>{activeItem.workspace}</span>
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className={css.kpiLabel}>Grand Total</div>
              <div className={`${css.kpiValue} ${css.kpiValueAccent}`} data-testid="finance-invoice-grand-total">
                {isLockedUnparsed ? '—' : formatPaiseInr(invoice.grand_total_paise)}
              </div>
            </div>
          </div>

          <div className={css.checksRow} aria-label="Invoice reconciliation checks" data-testid="finance-invoice-checks">
            {activeItem.checks.map((chk) => (
              <span
                key={chk.id}
                className={`${css.checkPill} ${chk.passed ? css.checkPass : css.checkWarn}`}
                title={chk.detail}
              >
                <Icon name={chk.passed ? 'checkCircle' : 'alert'} size={13} />
                <span>{chk.label}</span>
              </span>
            ))}
          </div>

          <div className={css.tableWrap}>
            <table className={css.table} aria-label="Invoice line items">
              <thead>
                <tr>
                  <th>Line item</th>
                  <th>HSN/SAC</th>
                  <th className={css.numCol}>Qty</th>
                  <th className={css.numCol}>Unit</th>
                  <th className={css.numCol}>Discount</th>
                  <th className={css.numCol}>Net</th>
                  <th className={css.numCol}>GST</th>
                </tr>
              </thead>
              <tbody>
                {invoice.line_items.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-3, #7488A0)' }}>
                      {isLockedUnparsed
                        ? 'Unlock the password-protected PDF on the right to inspect and parse line items.'
                        : 'Summary-level bill (no itemized lines extracted).'}
                    </td>
                  </tr>
                ) : (
                  invoice.line_items.map((line, idx) => (
                    <tr key={`${line.description}-${idx}`}>
                      <td>{line.description}</td>
                      <td>{line.hsn_sac || '—'}</td>
                      <td className={css.numCol}>{line.quantity}</td>
                      <td className={css.numCol}>{formatPaiseInr(line.unit_price_paise)}</td>
                      <td className={css.numCol}>{formatPaiseInr(line.discount_paise)}</td>
                      <td className={css.numCol}>{formatPaiseInr(line.line_net_paise)}</td>
                      <td className={css.numCol}>
                        {typeof line.tax_paise === 'number' ? formatPaiseInr(line.tax_paise) : '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className={css.gstSummary} aria-label="GST split summary" data-testid="finance-gst-split">
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Subtotal</span>
              <span className={css.kpiValue}>{formatPaiseInr(invoice.subtotal_paise)}</span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>CGST</span>
              <span className={css.kpiValue}>{formatPaiseInr(invoice.cgst_paise ?? 0)}</span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>SGST</span>
              <span className={css.kpiValue}>{formatPaiseInr(invoice.sgst_paise ?? 0)}</span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>IGST</span>
              <span className={css.kpiValue}>{formatPaiseInr(invoice.igst_paise ?? 0)}</span>
            </div>
            <div className={css.kpiBox}>
              <span className={css.kpiLabel}>Total Tax</span>
              <span className={css.kpiValue}>{formatPaiseInr(invoice.total_tax_paise)}</span>
            </div>
          </div>

          <div className={css.controlsGrid}>
            <div className={css.field}>
              <label htmlFor="finance-account-select" className={css.fieldLabel}>
                Category / Account{accountLockedByStage ? ' (bound at cost receipt)' : ''}
              </label>
              <select
                id="finance-account-select"
                className={css.select}
                data-testid="finance-account-select"
                disabled={accountLockedByStage || isLockedUnparsed}
                value={selectedAccount}
                onChange={(e) => setAccountByDoc((prev) => ({ ...prev, [activeItem.id]: e.target.value }))}
              >
                {ACCOUNTING_CATEGORIES.map((cat) => (
                  <option key={cat.code} value={cat.code}>
                    {cat.label}
                  </option>
                ))}
              </select>
            </div>

            <div className={css.field}>
              <label htmlFor="finance-connector-select" className={css.fieldLabel}>
                Target Accounting Connector
              </label>
              <select
                id="finance-connector-select"
                className={css.select}
                data-testid="finance-connector-select"
                value={selectedProvider}
                onChange={(e) => setSelectedProvider(e.target.value as AccountingProvider)}
              >
                {effectiveConnectors.map((conn) => (
                  <option key={conn.provider} value={conn.provider}>
                    {conn.display_name}{conn.status === 'stub' && !conn.display_name.includes('later') ? ' [stub]' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={css.actionFooter}>
            <span className={css.safetyNote}>
              <Icon name="shield" size={14} />
              <span>
                {isLockedUnparsed
                  ? 'Unlock this password-protected PDF before queueing an accounting proposal.'
                  : isStubConnector
                    ? `${selectedConnector?.display_name ?? selectedProvider} adapter is a contract stub (501) — switch to Zoho Books to queue.`
                    : 'Creates a §11 approval proposal in Outbox — zero silent writes, zero AI calls on approval.'}
              </span>
            </span>
            <button
              type="button"
              className={css.primaryBtn}
              data-testid="finance-approve-queue-btn"
              disabled={isBusy || isStubConnector || isLockedUnparsed || activeItem.status === 'queued' || activeItem.status === 'filed'}
              onClick={() => void onApproveAndQueue(activeItem, { accountCode: selectedAccount, provider: selectedProvider })}
            >
              <Icon name="check" size={14} />
              <span>
                {isBusy
                  ? 'Queueing…'
                  : activeItem.status === 'queued'
                    ? 'Queued for Approval'
                    : activeItem.status === 'filed'
                      ? 'Filed'
                      : allChecksPassed
                        ? 'Approve & Queue'
                        : 'Queue for Review'}
              </span>
            </button>
          </div>
        </section>

        <TransientPdfPreview
          documentKey={activeItem.id}
          {...(activeItem.attachmentName ? { attachmentName: activeItem.attachmentName } : {})}
          passwordProtected={Boolean(activeItem.passwordProtected)}
          serverPdfUnlockEnabled={serverPdfUnlockEnabled}
          summaryLines={[
            `${invoice.vendor_name} · Inv #${invoice.invoice_number}`,
            `Grand total: ${formatPaiseInr(invoice.grand_total_paise)}`,
          ]}
        />
      </div>
    </div>
  )
}
