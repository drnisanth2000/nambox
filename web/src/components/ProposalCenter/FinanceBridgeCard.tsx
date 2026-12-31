// W2-D3 (PR W2-5): Compact 3-line Finance summary bridge card in Inbox Right Action Panel.
// Shows `Vendor · Inv # · ₹Total · Checks` + 1-click `Open in Finance →` deep-link
// or `Unlock & Parse` button when a finance PDF attachment is password-protected.
import type { RecordView } from '../../api/contract'
import { formatPaiseInr } from '../../api/finance'
import { Icon } from '../../app/icons'
import { Link } from '../../app/router'
import type { MailAttachmentItem } from './types'
import css from './ProposalCommandCenter.module.css'

export interface FinanceBridgeSummary {
  docType: 'invoice' | 'statement'
  vendorOrBank: string
  reference: string
  totalFormatted: string | null
  checksPassed: boolean | null
  checksLabel: string
  passwordProtected: boolean
  href: string
}

const FINANCE_FILENAME_RE = /(?:invoice|bill|statement|stmt|gst|receipt|ledger)/i
const PROTECTED_SENSITIVITIES = new Set(['phi', 'vault', 'patient', 'classified'])
const PATIENT_TAG_RE = /patient|classified/i

export function isProtectedPhiMail(mail: RecordView): boolean {
  if (mail.has_encrypted_fields) return true
  const recSens = typeof mail.sensitivity === 'string' ? mail.sensitivity.trim().toLowerCase() : ''
  if (recSens && PROTECTED_SENSITIVITIES.has(recSens)) return true

  const fields = mail.current.fields as Record<string, unknown>
  if (
    fields.held === true
    || (typeof fields.held === 'string' && fields.held.trim().length > 0)
    || fields.patient_classified === true
    || fields.is_patient_or_classified === true
  ) {
    return true
  }
  const fieldSens = typeof fields.sensitivity === 'string' ? fields.sensitivity.trim().toLowerCase() : ''
  if (fieldSens && PROTECTED_SENSITIVITIES.has(fieldSens)) return true

  for (const key of ['workspaces', 'workspace_tags', 'tags', 'nb_labels'] as const) {
    const arr = fields[key]
    if (Array.isArray(arr) && arr.some((v) => typeof v === 'string' && PATIENT_TAG_RE.test(v))) {
      return true
    }
  }
  return false
}

export function extractFinanceBridgeSummary(
  mail: RecordView,
  attachments: readonly MailAttachmentItem[],
): FinanceBridgeSummary | null {
  if (isProtectedPhiMail(mail)) return null
  const fields = mail.current.fields as Record<string, unknown>

  // 1. Explicit parsed invoice metadata
  const parsedInv = fields.parsed_invoice
  if (parsedInv && typeof parsedInv === 'object' && !Array.isArray(parsedInv)) {
    const inv = parsedInv as Record<string, unknown>
    const vendor = typeof inv.vendor_name === 'string' && inv.vendor_name.trim()
      ? inv.vendor_name.trim()
      : 'Parsed Invoice'
    const invNum = typeof inv.invoice_number === 'string' && inv.invoice_number.trim()
      ? `Inv #${inv.invoice_number.trim()}`
      : 'Invoice'
    const totalPaise = typeof inv.grand_total_paise === 'number' && Number.isSafeInteger(inv.grand_total_paise)
      ? inv.grand_total_paise
      : null
    const checksPassed = typeof fields.finance_checks_passed === 'boolean'
      ? fields.finance_checks_passed
      : true
    const hasLockedPdf = attachments.some((a) => a.isPdf && a.passwordProtected)
    return {
      docType: 'invoice',
      vendorOrBank: vendor,
      reference: invNum,
      totalFormatted: totalPaise !== null ? formatPaiseInr(totalPaise) : null,
      checksPassed,
      checksLabel: checksPassed ? 'Checks passed' : 'Needs review',
      passwordProtected: hasLockedPdf,
      href: hasLockedPdf
        ? `/finance?record=${encodeURIComponent(mail.id)}&tab=invoices&action=unlock`
        : `/finance?record=${encodeURIComponent(mail.id)}&tab=invoices`,
    }
  }

  // 2. Explicit parsed bank statement metadata
  const parsedStmt = fields.parsed_statement
  if (parsedStmt && typeof parsedStmt === 'object' && !Array.isArray(parsedStmt)) {
    const stmt = parsedStmt as Record<string, unknown>
    const bank = typeof stmt.bank_name === 'string' && stmt.bank_name.trim()
      ? stmt.bank_name.trim()
      : 'Bank Statement'
    const mask = typeof stmt.account_mask === 'string' && stmt.account_mask.trim()
      ? stmt.account_mask.trim()
      : 'Statement'
    const closingPaise = typeof stmt.closing_balance_paise === 'number' && Number.isSafeInteger(stmt.closing_balance_paise)
      ? stmt.closing_balance_paise
      : null
    const checksPassed = typeof fields.finance_checks_passed === 'boolean'
      ? fields.finance_checks_passed
      : true
    const hasLockedPdf = attachments.some((a) => a.isPdf && a.passwordProtected)
    return {
      docType: 'statement',
      vendorOrBank: bank,
      reference: mask,
      totalFormatted: closingPaise !== null ? `Closing ${formatPaiseInr(closingPaise)}` : null,
      checksPassed,
      checksLabel: checksPassed ? '6/6 Checks passed' : 'Needs review',
      passwordProtected: hasLockedPdf,
      href: hasLockedPdf
        ? `/finance?record=${encodeURIComponent(mail.id)}&tab=statements&action=unlock`
        : `/finance?record=${encodeURIComponent(mail.id)}&tab=statements`,
    }
  }

  // 3. Password-protected finance PDF attachment (invoice or bank statement) awaiting unlock & parse
  const lockedFinancePdf = attachments.find(
    (a) => a.isPdf && a.passwordProtected && FINANCE_FILENAME_RE.test(a.name),
  )
  if (lockedFinancePdf) {
    const isStatement = /statement|stmt/i.test(lockedFinancePdf.name)
    return {
      docType: isStatement ? 'statement' : 'invoice',
      vendorOrBank: lockedFinancePdf.name,
      reference: isStatement ? 'Protected Statement PDF' : 'Protected Invoice PDF',
      totalFormatted: null,
      checksPassed: null,
      checksLabel: 'Password protected',
      passwordProtected: true,
      href: `/finance?record=${encodeURIComponent(mail.id)}&tab=${isStatement ? 'statements' : 'invoices'}&action=unlock`,
    }
  }

  return null
}

export function FinanceBridgeCard({
  mail,
  attachments,
  masked = false,
}: {
  mail: RecordView
  attachments: readonly MailAttachmentItem[]
  masked?: boolean
}) {
  if (masked || isProtectedPhiMail(mail)) return null
  const summary = extractFinanceBridgeSummary(mail, attachments)
  if (!summary) return null

  return (
    <div className={css.financeBridgeCard} data-testid="finance-bridge-card">
      <div className={css.financeBridgeLine1}>
        <span className={css.financeBridgeTitle}>
          <Icon name={summary.docType === 'statement' ? 'bank' : 'finance'} size={14} />
          <span>{summary.vendorOrBank}</span>
          <span>·</span>
          <span>{summary.reference}</span>
        </span>
      </div>
      <div className={css.financeBridgeLine2}>
        {summary.totalFormatted ? (
          <strong data-testid="finance-bridge-total">{summary.totalFormatted}</strong>
        ) : null}
        {summary.totalFormatted ? <span>·</span> : null}
        <span
          className={
            summary.checksPassed === true
              ? css.financeBridgeCheckPass
              : css.financeBridgeCheckWarn
          }
          data-testid="finance-bridge-checks"
        >
          <Icon name={summary.passwordProtected ? 'lock' : summary.checksPassed ? 'checkCircle' : 'alert'} size={12} />
          <span>{summary.checksLabel}</span>
        </span>
      </div>
      <div className={css.financeBridgeLine3}>
        <Link
          to={summary.href}
          className={css.financeBridgeBtn}
          data-testid={summary.passwordProtected ? 'finance-unlock-parse-link' : 'finance-open-link'}
        >
          <Icon name={summary.passwordProtected ? 'lock' : 'finance'} size={13} />
          <span>{summary.passwordProtected ? 'Unlock & Parse' : 'Open in Finance →'}</span>
        </Link>
      </div>
    </div>
  )
}
