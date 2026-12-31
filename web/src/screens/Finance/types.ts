// W2-D3 (PR W2-5): Pure UI types, exact integer-paise reconciliation checks,
// and 100% synthetic preview fixtures for the Finance screen (`/finance`).
import type {
  BankStatementReconcileRowInput,
  ParsedInvoice,
  ParsedStatement,
  ParsedStatementRow,
} from '../../api/finance'
import type { RecordView } from '../../api/contract'

export type FinanceTabKey = 'invoices' | 'statements' | 'reconciliation' | 'imprint'

export interface FinanceCheckItem {
  id: string
  label: string
  passed: boolean
  detail: string
}

export interface FinanceInvoiceItem {
  id: string
  sourceRecordId?: string
  dealRecordId?: string
  dealStage?: string
  dealPhoneContextNote?: string | null
  workspace: string
  status: 'unposted' | 'queued' | 'filed'
  passwordProtected?: boolean
  unparsedLocked?: boolean
  attachmentName?: string
  invoice: ParsedInvoice
  defaultAccountCode: string
  checks: FinanceCheckItem[]
}

export interface FinanceStatementItem {
  id: string
  sourceRecordId?: string
  workspace: 'Personal A/c' | 'Company A/c' | string
  status: 'unreconciled' | 'reconciled'
  passwordProtected?: boolean
  unparsedLocked?: boolean
  attachmentName?: string
  statement: ParsedStatement
}

export interface SixWayStatementCheck {
  passed: boolean
  openingBalancePaise: number
  closingBalancePaise: number
  computedClosingPaise: number
  totalDebitPaise: number
  computedDebitPaise: number
  totalCreditPaise: number
  computedCreditPaise: number
  rowCount: number
  declaredRowCount: number
  checks: FinanceCheckItem[]
}

export const ACCOUNTING_CATEGORIES: ReadonlyArray<{ code: string; label: string }> = [
  { code: '5010', label: 'Medical & Clinic Supplies (5010)' },
  { code: '5020', label: 'Software & Cloud Subscriptions (5020)' },
  { code: '5030', label: 'Professional & Consulting Fees (5030)' },
  { code: '5040', label: 'Equipment & Maintenance (5040)' },
  { code: '5050', label: 'Office Utilities & Telecom (5050)' },
  { code: '5060', label: 'Travel & Conveyance (5060)' },
]

export const INDIA_FY_OPTIONS: ReadonlyArray<string> = [
  'FY2026-27',
  'FY2025-26',
  'FY2024-25',
]

export const ISOLATED_WORKSPACES: ReadonlyArray<'Personal A/c' | 'Company A/c'> = [
  'Company A/c',
  'Personal A/c',
]

/** Exact integer paise arithmetic checks for an invoice (zero floating-point drift). */
export function evaluateInvoiceChecks(invoice: ParsedInvoice): FinanceCheckItem[] {
  let computedSubtotal = 0
  let lineMathOk = true
  for (const line of invoice.line_items) {
    const expectedNet = Math.round((line.unit_price_paise - line.discount_paise) * line.quantity)
    if (expectedNet !== line.line_net_paise) {
      lineMathOk = false
    }
    computedSubtotal += line.line_net_paise
  }
  const subtotalOk = computedSubtotal === invoice.subtotal_paise
  const gstParts = (invoice.cgst_paise ?? 0) + (invoice.sgst_paise ?? 0) + (invoice.igst_paise ?? 0)
  const taxSplitOk = gstParts === 0 || gstParts === invoice.total_tax_paise
  const grandTotalOk = invoice.subtotal_paise + invoice.total_tax_paise === invoice.grand_total_paise
  const hasMetadata = Boolean(invoice.invoice_number.trim() && invoice.invoice_date.trim() && invoice.vendor_name.trim())

  return [
    {
      id: 'line-math',
      label: 'Line item math',
      passed: lineMathOk && subtotalOk,
      detail: lineMathOk && subtotalOk ? 'All line nets sum to subtotal' : 'Line item total differs from subtotal',
    },
    {
      id: 'gst-split',
      label: 'GST split',
      passed: taxSplitOk,
      detail: taxSplitOk ? 'CGST/SGST/IGST matches total tax' : 'Tax components do not match total tax',
    },
    {
      id: 'grand-total',
      label: 'Grand total',
      passed: grandTotalOk,
      detail: grandTotalOk ? 'Subtotal + tax equals grand total' : 'Grand total arithmetic mismatch',
    },
    {
      id: 'invoice-meta',
      label: 'Header fields',
      passed: hasMetadata,
      detail: hasMetadata ? 'Vendor, invoice number, and date present' : 'Missing vendor, invoice number, or date',
    },
  ]
}

/** 6-way exact integer paise reconciliation for a bank statement (Opening, Closing, Debit, Credit, Count, Running Balances). */
export function evaluateStatementSixWay(statement: ParsedStatement): SixWayStatementCheck {
  let computedDebit = 0
  let computedCredit = 0
  let runningBalance = statement.opening_balance_paise
  let runningBalancesMatch = true
  let nonNegative = true

  for (const row of statement.rows) {
    if (row.debit_paise < 0 || row.credit_paise < 0) {
      nonNegative = false
    }
    computedDebit += row.debit_paise
    computedCredit += row.credit_paise
    runningBalance = runningBalance - row.debit_paise + row.credit_paise
    if (typeof row.balance_paise === 'number' && Number.isSafeInteger(row.balance_paise)) {
      if (row.balance_paise !== runningBalance) {
        runningBalancesMatch = false
      }
    }
  }
  const computedClosing = runningBalance
  const debitMatch = computedDebit === statement.total_debit_paise
  const creditMatch = computedCredit === statement.total_credit_paise
  const closingMatch = computedClosing === statement.closing_balance_paise && runningBalancesMatch
  const countMatch = statement.rows.length === statement.row_count
  const periodValid = Boolean(statement.period_start && statement.period_end && statement.period_start <= statement.period_end)

  const checks: FinanceCheckItem[] = [
    {
      id: 'opening-closing',
      label: 'Opening - Debit + Credit = Closing',
      passed: closingMatch,
      detail: !runningBalancesMatch
        ? 'Intermediate row balance does not match running calculation'
        : closingMatch
          ? 'Exact paise balance match'
          : 'Closing balance does not match row totals',
    },
    {
      id: 'debit-sum',
      label: 'Total debits',
      passed: debitMatch,
      detail: debitMatch ? 'Sum of debits matches statement summary' : 'Debit sum mismatch',
    },
    {
      id: 'credit-sum',
      label: 'Total credits',
      passed: creditMatch,
      detail: creditMatch ? 'Sum of credits matches statement summary' : 'Credit sum mismatch',
    },
    {
      id: 'row-count',
      label: 'Row count',
      passed: countMatch,
      detail: countMatch ? `${statement.rows.length} rows verified` : `Expected ${statement.row_count}, found ${statement.rows.length}`,
    },
    {
      id: 'period',
      label: 'Statement period',
      passed: periodValid,
      detail: periodValid ? `${statement.period_start} to ${statement.period_end}` : 'Missing or invalid statement date range',
    },
    {
      id: 'sign-sanity',
      label: 'Non-negative legs',
      passed: nonNegative && computedDebit >= 0 && computedCredit >= 0,
      detail: nonNegative ? 'All debit/credit columns valid' : 'Negative leg detected',
    },
  ]

  return {
    passed: checks.every((c) => c.passed),
    openingBalancePaise: statement.opening_balance_paise,
    closingBalancePaise: statement.closing_balance_paise,
    computedClosingPaise: computedClosing,
    totalDebitPaise: statement.total_debit_paise,
    computedDebitPaise: computedDebit,
    totalCreditPaise: statement.total_credit_paise,
    computedCreditPaise: computedCredit,
    rowCount: statement.rows.length,
    declaredRowCount: statement.row_count,
    checks,
  }
}

export function statementToReconcileRows(
  statement: ParsedStatement,
  workspace: string,
): BankStatementReconcileRowInput[] {
  const out: BankStatementReconcileRowInput[] = []
  statement.rows.forEach((row, idx) => {
    const hasDebit = row.debit_paise > 0
    const hasCredit = row.credit_paise > 0
    if (hasDebit && hasCredit) {
      // Preserve both positive legs with distinct row IDs — never silently discard the credit leg.
      out.push({
        row_id: `stmt-row-${idx + 1}-dr`,
        date: row.date,
        amount_paise: row.debit_paise,
        direction: 'debit',
        description: row.description,
        reference_no: row.reference ?? null,
        workspace,
      })
      out.push({
        row_id: `stmt-row-${idx + 1}-cr`,
        date: row.date,
        amount_paise: row.credit_paise,
        direction: 'credit',
        description: row.description,
        reference_no: row.reference ?? null,
        workspace,
      })
    } else if (hasDebit) {
      out.push({
        row_id: `stmt-row-${idx + 1}`,
        date: row.date,
        amount_paise: row.debit_paise,
        direction: 'debit',
        description: row.description,
        reference_no: row.reference ?? null,
        workspace,
      })
    } else if (hasCredit) {
      out.push({
        row_id: `stmt-row-${idx + 1}`,
        date: row.date,
        amount_paise: row.credit_paise,
        direction: 'credit',
        description: row.description,
        reference_no: row.reference ?? null,
        workspace,
      })
    }
  })
  return out
}

const PROTECTED_SENSITIVITIES = new Set(['phi', 'vault', 'patient', 'classified'])
const PATIENT_TAG_RE = /patient|classified/i

/** Shared fail-closed PHI check usable on both full RecordView and SlimRecordItem fields. */
export function isProtectedPhiFields(
  fields: Record<string, unknown> | null | undefined,
  opts: { hasEncryptedFields?: boolean; sensitivity?: string | null } = {},
): boolean {
  if (opts.hasEncryptedFields) return true
  const recSens = typeof opts.sensitivity === 'string' ? opts.sensitivity.trim().toLowerCase() : ''
  if (recSens && PROTECTED_SENSITIVITIES.has(recSens)) return true

  if (!fields || typeof fields !== 'object') return false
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

/** Fail-closed guard: never extract or surface finance data from PHI / Patient / Classified / held records. */
export function isProtectedPhiRecord(record: RecordView): boolean {
  return isProtectedPhiFields(record.current.fields as Record<string, unknown>, {
    hasEncryptedFields: Boolean(record.has_encrypted_fields),
    sensitivity: typeof record.sensitivity === 'string' ? record.sensitivity : null,
  })
}

/** Extracts a ParsedInvoice from a canonical record if present (fail-closed on PHI/classified records; zero synthetic fallback dates). */
export function extractInvoiceFromRecord(record: RecordView): FinanceInvoiceItem | null {
  if (isProtectedPhiRecord(record)) return null
  const f = record.current.fields as Record<string, unknown>
  const parsed = f.parsed_invoice
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const inv = parsed as Partial<ParsedInvoice>
  if (typeof inv.vendor_name !== 'string' || typeof inv.invoice_number !== 'string') return null
  if (typeof inv.grand_total_paise !== 'number' || !Number.isSafeInteger(inv.grand_total_paise)) return null
  const full: ParsedInvoice = {
    vendor_name: inv.vendor_name,
    vendor_gstin: inv.vendor_gstin ?? null,
    buyer_name: inv.buyer_name ?? null,
    buyer_gstin: inv.buyer_gstin ?? null,
    invoice_number: inv.invoice_number,
    invoice_date: typeof inv.invoice_date === 'string' ? inv.invoice_date.trim() : '',
    due_date: inv.due_date ?? null,
    po_number: inv.po_number ?? null,
    currency: 'INR',
    line_items: Array.isArray(inv.line_items) ? inv.line_items : [],
    subtotal_paise: typeof inv.subtotal_paise === 'number' ? inv.subtotal_paise : inv.grand_total_paise,
    ...(typeof inv.cgst_paise === 'number' ? { cgst_paise: inv.cgst_paise } : {}),
    ...(typeof inv.sgst_paise === 'number' ? { sgst_paise: inv.sgst_paise } : {}),
    ...(typeof inv.igst_paise === 'number' ? { igst_paise: inv.igst_paise } : {}),
    total_tax_paise: typeof inv.total_tax_paise === 'number' ? inv.total_tax_paise : 0,
    grand_total_paise: inv.grand_total_paise,
    notes: inv.notes ?? null,
  }
  const workspaces = Array.isArray(f.workspaces) ? f.workspaces : []
  const workspace = typeof workspaces[0] === 'string' ? workspaces[0] : 'Company A/c'
  return {
    id: record.id,
    sourceRecordId: record.id,
    workspace,
    status: f.finance_status === 'filed' ? 'filed' : f.finance_status === 'queued' ? 'queued' : 'unposted',
    attachmentName: typeof f.attachment_name === 'string' ? f.attachment_name : `${inv.invoice_number}.pdf`,
    invoice: full,
    defaultAccountCode: '5010',
    checks: evaluateInvoiceChecks(full),
  }
}

/** Extracts a ParsedStatement from a canonical record if present (fail-closed on PHI/classified records; zero synthetic fallback dates). */
export function extractStatementFromRecord(record: RecordView): FinanceStatementItem | null {
  if (isProtectedPhiRecord(record)) return null
  const f = record.current.fields as Record<string, unknown>
  const parsed = f.parsed_statement
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const stmt = parsed as Partial<ParsedStatement>
  if (typeof stmt.bank_name !== 'string' || !stmt.bank_name.trim()) return null
  if (typeof stmt.opening_balance_paise !== 'number' || !Number.isSafeInteger(stmt.opening_balance_paise)) return null
  if (typeof stmt.closing_balance_paise !== 'number' || !Number.isSafeInteger(stmt.closing_balance_paise)) return null
  const rows = Array.isArray(stmt.rows) ? stmt.rows : []
  const computedDebit = rows.reduce((acc, r) => acc + (typeof r.debit_paise === 'number' ? r.debit_paise : 0), 0)
  const computedCredit = rows.reduce((acc, r) => acc + (typeof r.credit_paise === 'number' ? r.credit_paise : 0), 0)
  const full: ParsedStatement = {
    bank_name: stmt.bank_name.trim(),
    account_mask: stmt.account_mask ?? null,
    currency: 'INR',
    period_start: typeof stmt.period_start === 'string' ? stmt.period_start.trim() : '',
    period_end: typeof stmt.period_end === 'string' ? stmt.period_end.trim() : '',
    opening_balance_paise: stmt.opening_balance_paise,
    closing_balance_paise: stmt.closing_balance_paise,
    total_debit_paise: typeof stmt.total_debit_paise === 'number' ? stmt.total_debit_paise : computedDebit,
    total_credit_paise: typeof stmt.total_credit_paise === 'number' ? stmt.total_credit_paise : computedCredit,
    row_count: typeof stmt.row_count === 'number' ? stmt.row_count : rows.length,
    rows,
  }
  const workspaces = Array.isArray(f.workspaces) ? f.workspaces : []
  const workspace = typeof workspaces[0] === 'string' ? workspaces[0] : 'Company A/c'
  return {
    id: record.id,
    sourceRecordId: record.id,
    workspace,
    status: f.finance_status === 'reconciled' ? 'reconciled' : 'unreconciled',
    attachmentName: typeof f.attachment_name === 'string' ? f.attachment_name : `${full.bank_name}-statement.pdf`,
    statement: full,
  }
}

export const FINANCE_FILENAME_RE = /(?:invoice|bill|statement|stmt|gst|receipt|ledger)/i

/**
 * Creates a locked-PDF placeholder item when deep-linking `/finance?record=<id>&action=unlock`
 * for a non-PHI email with a password-protected finance PDF that has not been parsed yet.
 */
export function extractLockedFinancePlaceholder(
  record: RecordView,
  preferredTab: FinanceTabKey,
): { kind: 'invoice'; item: FinanceInvoiceItem } | { kind: 'statement'; item: FinanceStatementItem } | null {
  if (isProtectedPhiRecord(record)) return null
  const f = record.current.fields as Record<string, unknown>
  const rawAtts = Array.isArray(f.attachments) ? f.attachments : []
  const lockedPdfs = rawAtts.filter((a): a is Record<string, unknown> => {
    if (!a || typeof a !== 'object') return false
    const obj = a as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name : ''
    const mime = typeof obj.mime === 'string' ? obj.mime : ''
    const isPdf = mime.toLowerCase().includes('pdf') || name.toLowerCase().endsWith('.pdf')
    return isPdf && obj.password_protected === true
  })
  // Match the exact same finance-filename selector used by FinanceBridgeCard before falling back.
  const lockedPdf =
    lockedPdfs.find((a) => typeof a.name === 'string' && FINANCE_FILENAME_RE.test(a.name))
    ?? lockedPdfs[0]
  if (!lockedPdf) return null

  const attName = typeof lockedPdf.name === 'string' && lockedPdf.name.trim() ? lockedPdf.name.trim() : 'Protected Document.pdf'
  const title = typeof f.title === 'string' && f.title.trim() ? f.title.trim() : attName
  const workspaces = Array.isArray(f.workspaces) ? f.workspaces : []
  const workspace = typeof workspaces[0] === 'string' ? workspaces[0] : 'Company A/c'
  const isStatement = preferredTab === 'statements' || /statement|stmt/i.test(attName)

  if (isStatement) {
    const stmt: ParsedStatement = {
      bank_name: title,
      account_mask: null,
      currency: 'INR',
      period_start: '',
      period_end: '',
      opening_balance_paise: 0,
      closing_balance_paise: 0,
      total_debit_paise: 0,
      total_credit_paise: 0,
      row_count: 0,
      rows: [],
    }
    return {
      kind: 'statement',
      item: {
        id: record.id,
        sourceRecordId: record.id,
        workspace,
        status: 'unreconciled',
        passwordProtected: true,
        unparsedLocked: true,
        attachmentName: attName,
        statement: stmt,
      },
    }
  }

  const inv: ParsedInvoice = {
    vendor_name: title,
    invoice_number: 'Locked PDF',
    invoice_date: '',
    currency: 'INR',
    line_items: [],
    subtotal_paise: 0,
    total_tax_paise: 0,
    grand_total_paise: 0,
    notes: 'Unlock this password-protected PDF on your Mac Helper or load an unlocked local copy to parse line items.',
  }
  return {
    kind: 'invoice',
    item: {
      id: record.id,
      sourceRecordId: record.id,
      workspace,
      status: 'unposted',
      passwordProtected: true,
      unparsedLocked: true,
      attachmentName: attName,
      invoice: inv,
      defaultAccountCode: '5010',
      checks: [
        {
          id: 'locked-pdf',
          label: 'Unlock required',
          passed: false,
          detail: 'Unlock password-protected PDF before reviewing or queueing',
        },
      ],
    },
  }
}

/** 100% synthetic sample invoices for offline/StandIn preview (Rule 1: zero real data). */
export function buildSyntheticInvoices(): FinanceInvoiceItem[] {
  const inv1: ParsedInvoice = {
    vendor_name: 'Harbour Diagnostic Supplies Pvt Ltd',
    vendor_gstin: '27SYNTH0001A1Z5',
    buyer_name: 'Sample Clinic Practice',
    buyer_gstin: '27SYNTH0099B1Z2',
    invoice_number: 'HDS-2026-0412',
    invoice_date: '2026-12-10',
    due_date: '2026-12-25',
    po_number: 'PO-2026-118',
    currency: 'INR',
    line_items: [
      {
        description: 'Sterile Examination Gloves (Box of 100)',
        hsn_sac: '40151100',
        quantity: 10,
        unit_price_paise: 45_000,
        discount_paise: 0,
        line_net_paise: 450_000,
        tax_rate_bps: 1800,
        tax_paise: 81_000,
      },
      {
        description: 'Digital Thermometer Calibration Kit',
        hsn_sac: '90251990',
        quantity: 2,
        unit_price_paise: 125_000,
        discount_paise: 5_000,
        line_net_paise: 240_000,
        tax_rate_bps: 1800,
        tax_paise: 43_200,
      },
    ],
    subtotal_paise: 690_000,
    cgst_paise: 62_100,
    sgst_paise: 62_100,
    igst_paise: 0,
    total_tax_paise: 124_200,
    grand_total_paise: 814_200,
    notes: 'Synthetic invoice fixture for Finance review.',
  }

  const inv2: ParsedInvoice = {
    vendor_name: 'CloudPulse Hosting India',
    vendor_gstin: '29SYNTH0002C1Z8',
    buyer_name: 'Sample Clinic Practice',
    buyer_gstin: '27SYNTH0099B1Z2',
    invoice_number: 'CPH-2026-9901',
    invoice_date: '2026-12-12',
    due_date: '2026-12-27',
    currency: 'INR',
    line_items: [
      {
        description: 'Managed Encrypted Backup Storage (Monthly)',
        hsn_sac: '998315',
        quantity: 1,
        unit_price_paise: 250_000,
        discount_paise: 0,
        line_net_paise: 250_000,
        tax_rate_bps: 1800,
        tax_paise: 45_000,
      },
    ],
    subtotal_paise: 250_000,
    cgst_paise: 0,
    sgst_paise: 0,
    igst_paise: 45_000,
    total_tax_paise: 45_000,
    grand_total_paise: 295_000,
    notes: 'Inter-state IGST 18% synthetic fixture.',
  }

  return [
    {
      id: '00000000-0000-7000-8000-000000000101',
      workspace: 'Company A/c',
      status: 'unposted',
      attachmentName: '2026-12-10 Harbour-Diagnostic-HDS-2026-0412.pdf',
      invoice: inv1,
      defaultAccountCode: '5010',
      checks: evaluateInvoiceChecks(inv1),
    },
    {
      id: '00000000-0000-7000-8000-000000000102',
      workspace: 'Company A/c',
      status: 'unposted',
      attachmentName: '2026-12-12 CloudPulse-CPH-2026-9901.pdf',
      invoice: inv2,
      defaultAccountCode: '5020',
      checks: evaluateInvoiceChecks(inv2),
    },
  ]
}

/** 100% synthetic 120-row bank statement fixture to verify 100-300+ row smooth scroll & exact 6-way paise math. */
export function buildSyntheticStatement(rowCount = 120): FinanceStatementItem {
  const opening = 45_000_000 // ₹4,50,000.00
  const rows: ParsedStatementRow[] = []
  let running = opening
  let totalDebit = 0
  let totalCredit = 0

  const vendors = [
    'NEFT HARBOUR DIAGNOSTIC SUPPLIES',
    'UPI CLOUDPULSE HOSTING INDIA',
    'IMPS METRO LAB CONSUMABLES',
    'NEFT SUNRISE INSTRUMENT SERVICE',
    'UPI CITY TELECOM FIBER',
    'NEFT PATIENT SETTLEMENT BATCH',
  ]

  for (let i = 0; i < rowCount; i += 1) {
    const day = String(((i % 28) + 1)).padStart(2, '0')
    const month = i < 60 ? '11' : '12'
    const isCredit = i % 5 === 0
    const amount = isCredit ? (150_000 + (i % 7) * 25_000) : (42_000 + (i % 11) * 18_500)
    const debit = isCredit ? 0 : amount
    const credit = isCredit ? amount : 0
    running = running - debit + credit
    totalDebit += debit
    totalCredit += credit
    rows.push({
      date: `2026-${month}-${day}`,
      description: `${vendors[i % vendors.length]} #${String(i + 1).padStart(3, '0')}`,
      reference: `UTR26${month}${day}${String(1000 + i)}`,
      debit_paise: debit,
      credit_paise: credit,
      balance_paise: running,
    })
  }

  return {
    id: 'synth-stmt-1',
    workspace: 'Company A/c',
    status: 'unreconciled',
    attachmentName: '2026-12-14 Synthetic-Bank-Statement-XXXX4821.pdf',
    statement: {
      bank_name: 'Synthetic Commercial Bank',
      account_mask: 'XXXX4821',
      currency: 'INR',
      period_start: '2026-11-01',
      period_end: '2026-12-28',
      opening_balance_paise: opening,
      closing_balance_paise: running,
      total_debit_paise: totalDebit,
      total_credit_paise: totalCredit,
      row_count: rows.length,
      rows,
    },
  }
}
