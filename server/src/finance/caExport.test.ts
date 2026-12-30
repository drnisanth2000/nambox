// W2-3 (V2-21 Part 2, V2-25): Unit + live Postgres 17 HTTP integration tests for
// CA FY Zip/CSV Export Pack and 1-to-1 Bank Statement Reconciliation.
// 100% synthetic fixtures only — zero real financial data, account numbers, GSTINs, or names.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AuthService } from '../auth/AuthService.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  buildCaExportPack,
  buildCaExportZip,
  buildZipArchive,
  crc32,
  formatCsvCell,
  isExcludedFromCaExport,
  loadCanonicalFinanceRecordsFromDb,
  parseIndiaFy,
  rupeesToExactPaise,
  sumPaiseSafe,
  type CaExportRowRecord,
} from './caExport.js';
import {
  extractRecordedTransactions,
  reconcileBankStatement,
  type BankStatementRow,
  type RecordedTransaction,
} from './reconcile.js';

const TENANT_A = '0190f000-0000-7000-8000-00000000c301';
const TENANT_B = '0190f000-0000-7000-8000-00000000c302';
const SYSTEM = { id: null, kind: 'system' as const };
const FIXED_NOW = new Date('2026-12-29T12:00:00.000Z');

/** Pure-TS STORE ZIP reader to verify Local Headers, Central Directory, EOCD, and CRC-32. */
function parseStoreZip(buf: Buffer): Map<string, Buffer> {
  // Verify EOCD at end of archive
  const eocdOffset = buf.length - 22;
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  expect(buf.readUInt32LE(eocdOffset)).toBe(0x06054b50);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const files = new Map<string, Buffer>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(buf.readUInt32LE(pos)).toBe(0x02014b50);
    const method = buf.readUInt16LE(pos + 10);
    expect(method).toBe(0); // STORE
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    // Verify Local File Header matches Central Directory
    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + size);
    expect(crc32(data)).toBe(expectedCrc);

    files.set(name, Buffer.from(data));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  expect(pos).toBe(eocdOffset);
  return files;
}

describe('W2-3 CA Export unit tests', () => {
  it('enforces strict India Financial Year boundaries (Mar 31 vs Apr 1) and rejects invalid FY labels', () => {
    const fy = parseIndiaFy('FY2026-27');
    expect(fy).toEqual({
      label: 'FY2026-27',
      startYear: 2026,
      endYear: 2027,
      startDate: '2026-04-01',
      endDate: '2027-03-31',
    });

    expect(() => parseIndiaFy('FY2026-28')).toThrow(/Invalid financial year/);
    expect(() => parseIndiaFy('2026-27')).toThrow(/Invalid financial year/);
    expect(() => parseIndiaFy('FY2026')).toThrow(/Invalid financial year/);

    const records: CaExportRowRecord[] = [
      {
        id: '0190f000-0000-7000-8000-000000000001',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          title: 'Prior FY Edge',
          upi_merchant: 'Prior FY Store',
          upi_amount_paise: 10000,
          upi_direction: 'debit',
          source_date: '2026-03-31',
        },
        attachments: [],
        workspaces: ['Personal'],
        tags: ['money'],
        source_date: '2026-03-31',
        occurred_at: '2026-03-31T10:00:00.000Z',
        version_created_at: '2026-03-31T10:00:00.000Z',
      },
      {
        id: '0190f000-0000-7000-8000-000000000002',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          title: 'FY Start Edge',
          upi_merchant: 'April First Cafe',
          upi_amount_paise: 25050,
          upi_direction: 'debit',
          source_date: '2026-04-01',
        },
        attachments: [],
        workspaces: ['Personal'],
        tags: ['money'],
        source_date: '2026-04-01',
        occurred_at: '2026-04-01T10:00:00.000Z',
        version_created_at: '2026-04-01T10:00:00.000Z',
      },
      {
        id: '0190f000-0000-7000-8000-000000000003',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          title: 'FY End Edge',
          upi_merchant: 'March End Pharmacy',
          upi_amount_paise: 49950,
          upi_direction: 'debit',
          source_date: '2027-03-31',
        },
        attachments: [],
        workspaces: ['Personal'],
        tags: ['money'],
        source_date: '2027-03-31',
        occurred_at: '2027-03-31T10:00:00.000Z',
        version_created_at: '2027-03-31T10:00:00.000Z',
      },
      {
        id: '0190f000-0000-7000-8000-000000000004',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          title: 'Next FY Edge',
          upi_merchant: 'Next FY Store',
          upi_amount_paise: 99900,
          upi_direction: 'debit',
          source_date: '2027-04-01',
        },
        attachments: [],
        workspaces: ['Personal'],
        tags: ['money'],
        source_date: '2027-04-01',
        occurred_at: '2027-04-01T10:00:00.000Z',
        version_created_at: '2027-04-01T10:00:00.000Z',
      },
    ];

    const pack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Personal',
      records,
      generatedAt: FIXED_NOW,
    });

    expect(pack.rows.personal_upi.map((r) => r.merchant)).toEqual([
      'April First Cafe',
      'March End Pharmacy',
    ]);
    expect(pack.manifest.totals_paise.personal_upi_debit_paise).toBe(75000);
  });

  it('maintains exact integer paise math without floating-point drift', () => {
    expect(rupeesToExactPaise(19.99)).toBe(1999);
    expect(rupeesToExactPaise('1,234.56')).toBe(123456);
    expect(rupeesToExactPaise(0.1)! + rupeesToExactPaise(0.2)!).toBe(30);
    expect(rupeesToExactPaise('₹999.99')).toBe(99999);
  });

  it('neutralizes CSV formula-injection payloads (=, +, -, @, tab, CR, leading spaces)', () => {
    expect(formatCsvCell('=CMD|" /C calc"!A0')).toBe('"\'=CMD|"" /C calc""!A0"');
    expect(formatCsvCell('+1+1')).toBe("'+1+1");
    expect(formatCsvCell('-2+3')).toBe("'-2+3");
    expect(formatCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(formatCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(formatCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(formatCsvCell('   =HYPERLINK("https://example.invalid")')).toBe(
      '"\'   =HYPERLINK(""https://example.invalid"")"',
    );
    // Safe integer paise numbers remain unquoted numeric cells
    expect(formatCsvCell(125050)).toBe('125050');
    expect(formatCsvCell(-5000)).toBe('-5000');
  });

  it('builds a valid PKZIP STORE archive verified by both pure-TS parser and Python zipfile', () => {
    const zip = buildZipArchive([
      { name: 'manifest.json', content: '{"ok":true}\n' },
      { name: 'notes.csv', content: 'a,b\r\n"hello, world",₹100.00\r\n' },
    ], FIXED_NOW);

    const parsed = parseStoreZip(zip);
    expect(parsed.get('manifest.json')?.toString('utf8')).toBe('{"ok":true}\n');
    expect(parsed.get('notes.csv')?.toString('utf8')).toBe('a,b\r\n"hello, world",₹100.00\r\n');

    // Cross-verify with Python stdlib zipfile (CRC + headers + decompression)
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        'import sys, io, zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; print(",".join(sorted(z.namelist())))',
      ],
      { input: zip, encoding: 'utf8' },
    ).trim();
    expect(pyOut).toBe('manifest.json,notes.csv');
  });

  it('enforces strict Personal vs Company isolation and excludes PHI/vault records', () => {
    const records: CaExportRowRecord[] = [
      {
        id: '0190f000-0000-7000-8000-000000000101',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          upi_merchant: 'Synthetic Cafe Alpha',
          upi_amount_paise: 32500,
          upi_direction: 'debit',
          upi_category: 'Food & Dining',
          upi_note: '=Team lunch',
          source_date: '2026-06-15',
        },
        attachments: [],
        workspaces: ['Personal A/c'],
        tags: ['money'],
        source_date: '2026-06-15',
        occurred_at: '2026-06-15T09:00:00.000Z',
        version_created_at: '2026-06-15T09:00:00.000Z',
      },
      {
        id: '0190f000-0000-7000-8000-000000000102',
        kind: 'mail',
        record_kind: 'company_netbanking',
        sensitivity: 'normal',
        fields: {
          counterparty: 'Synthetic Supply Corp',
          purpose: 'Lab consumables',
          netbanking_rail: 'NEFT',
          netbanking_direction: 'debit',
          netbanking_amount_paise: 1180000,
          taxable_paise: 1000000,
          gst_paise: 180000,
          vendor_gstin: '99TESTG0000A1Z5',
          reference_no: 'SYNTHNEFT20260616',
          source_date: '2026-06-16',
        },
        attachments: [{ name: 'vendor-bill.pdf', sha256: 'a'.repeat(64) }],
        workspaces: ['Company A/c'],
        tags: ['money', 'Bank-and-GST'],
        source_date: '2026-06-16',
        occurred_at: '2026-06-16T09:00:00.000Z',
        version_created_at: '2026-06-16T09:00:00.000Z',
      },
      // Cross-tagged record (Personal + Company) must fail closed for both
      {
        id: '0190f000-0000-7000-8000-000000000103',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'normal',
        fields: {
          upi_merchant: 'Mixed Contaminated Row',
          upi_amount_paise: 50000,
          source_date: '2026-06-17',
        },
        attachments: [],
        workspaces: ['Personal', 'Company'],
        tags: ['money'],
        source_date: '2026-06-17',
        occurred_at: '2026-06-17T09:00:00.000Z',
        version_created_at: '2026-06-17T09:00:00.000Z',
      },
      // PHI & Vault records must never appear in CA exports
      {
        id: '0190f000-0000-7000-8000-000000000104',
        kind: 'mail',
        record_kind: 'upi_transaction',
        sensitivity: 'phi',
        fields: {
          upi_merchant: 'Sensitive Clinic Record',
          upi_amount_paise: 99900,
          source_date: '2026-06-18',
        },
        attachments: [],
        workspaces: ['Personal'],
        tags: ['money'],
        source_date: '2026-06-18',
        occurred_at: '2026-06-18T09:00:00.000Z',
        version_created_at: '2026-06-18T09:00:00.000Z',
      },
      {
        id: '0190f000-0000-7000-8000-000000000105',
        kind: 'vault',
        record_kind: 'receipt',
        sensitivity: 'vault',
        fields: {
          counterparty: 'Vault Secret Item',
          amount_paise: 88800,
          source_date: '2026-06-19',
        },
        attachments: [],
        workspaces: ['Company'],
        tags: ['money'],
        source_date: '2026-06-19',
        occurred_at: '2026-06-19T09:00:00.000Z',
        version_created_at: '2026-06-19T09:00:00.000Z',
      },
    ];

    const personalPack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Personal',
      records,
      generatedAt: FIXED_NOW,
    });
    expect(personalPack.manifest.row_counts.personal_upi).toBe(1);
    expect(personalPack.manifest.row_counts.company_netbanking).toBe(0);
    expect(personalPack.files['personal-upi.csv']).toContain("'=Team lunch");
    expect(personalPack.files['personal-upi.csv']).not.toContain('Synthetic Supply Corp');
    expect(personalPack.files['personal-upi.csv']).not.toContain('Mixed Contaminated Row');
    expect(personalPack.files['personal-upi.csv']).not.toContain('Sensitive Clinic Record');

    const companyPack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Company',
      records,
      generatedAt: FIXED_NOW,
    });
    expect(companyPack.manifest.row_counts.company_netbanking).toBe(1);
    expect(companyPack.manifest.row_counts.personal_upi).toBe(0);
    expect(companyPack.manifest.totals_paise.company_gst_paise).toBe(180000);
    expect(companyPack.manifest.row_counts.file_index).toBe(1);
    expect(companyPack.rows.file_index[0]?.filed_filename).toBe('2026-06-16 vendor-bill.pdf');
    expect(companyPack.files['company-netbanking.csv']).not.toContain('Synthetic Cafe Alpha');
    expect(companyPack.files['company-netbanking.csv']).not.toContain('Vault Secret Item');

    // Verify manifest SHA-256 checksums match exact CSV bytes
    const expectedHash = createHash('sha256')
      .update(companyPack.files['company-netbanking.csv'], 'utf8')
      .digest('hex');
    expect(companyPack.manifest.checksums_sha256['company-netbanking.csv']).toBe(expectedHash);

    // ZIP round-trip on full CA export pack
    const zipBuf = buildCaExportZip(companyPack);
    const unzipped = parseStoreZip(zipBuf);
    expect(unzipped.size).toBe(6);
    expect(unzipped.get('company-netbanking.csv')?.toString('utf8')).toBe(companyPack.files['company-netbanking.csv']);
  });
});

describe('W2-3 Bank Statement Reconciliation unit tests', () => {
  it('performs 1-to-1 best-score ±3d matching, prevents double-matching, isolates workspaces, and conserves exact integer paise', () => {
    const statementRows: BankStatementRow[] = [
      // Should match rec-1 (same day + UTR match -> higher score than bank-2)
      {
        row_id: 'stmt-1',
        date: '2026-07-10',
        amount_paise: 50000,
        direction: 'debit',
        description: 'UPI/DR/SYNTHUTR000111/Synthetic Cafe Alpha',
        reference_no: 'SYNTHUTR000111',
      },
      // Duplicate amount on next day with NO second receipt -> MUST NOT double-match rec-1!
      {
        row_id: 'stmt-2',
        date: '2026-07-11',
        amount_paise: 50000,
        direction: 'debit',
        description: 'UPI/DR/SYNTHUTR000222/Synthetic Cafe Alpha',
        reference_no: 'SYNTHUTR000222',
      },
      // Matches rec-2 within +3 days boundary
      {
        row_id: 'stmt-3',
        date: '2026-07-15',
        amount_paise: 125075,
        direction: 'debit',
        description: 'UPI/DR/Synthetic Metro Transit',
        reference_no: null,
      },
      // Outside ±3 days window (4 days apart from rec-3) -> missing_receipt
      {
        row_id: 'stmt-4',
        date: '2026-07-25',
        amount_paise: 75000,
        direction: 'debit',
        description: 'UPI/DR/Synthetic Bookstore',
        reference_no: null,
      },
      // High-value unexplained debit (>= ₹10,000) -> unexplained_debit
      {
        row_id: 'stmt-5',
        date: '2026-07-26',
        amount_paise: 2500000,
        direction: 'debit',
        description: 'NEFT/DR/Unverified Party',
        reference_no: null,
      },
      // Generic narration debit -> unexplained_debit
      {
        row_id: 'stmt-6',
        date: '2026-07-27',
        amount_paise: 20000,
        direction: 'debit',
        description: 'ATM WDL',
        reference_no: null,
      },
      // Exact amount matching a Company record -> MUST NOT cross-match into Personal!
      {
        row_id: 'stmt-7',
        date: '2026-07-28',
        amount_paise: 420000,
        direction: 'debit',
        description: 'Synthetic Supply Corp',
        reference_no: 'SYNTHCOMP999',
      },
    ];

    const recordedTransactions: RecordedTransaction[] = [
      {
        record_id: 'rec-1',
        date: '2026-07-10',
        amount_paise: 50000,
        direction: 'debit',
        counterparty: 'Synthetic Cafe Alpha',
        reference_no: 'SYNTHUTR000111',
        record_kind: 'upi_transaction',
        workspace: 'Personal',
        title: 'Synthetic Cafe Alpha · ₹500',
      },
      {
        record_id: 'rec-2',
        date: '2026-07-12', // 3 days before stmt-3
        amount_paise: 125075,
        direction: 'debit',
        counterparty: 'Synthetic Metro Transit',
        reference_no: null,
        record_kind: 'upi_transaction',
        workspace: 'Personal',
        title: 'Synthetic Metro Transit · ₹1,250.75',
      },
      {
        record_id: 'rec-3',
        date: '2026-07-21', // 4 days before stmt-4 -> outside ±3d window
        amount_paise: 75000,
        direction: 'debit',
        counterparty: 'Synthetic Bookstore',
        reference_no: null,
        record_kind: 'upi_transaction',
        workspace: 'Personal',
        title: 'Synthetic Bookstore · ₹750',
      },
      // Company record must be ignored when reconciling Personal
      {
        record_id: 'rec-company-only',
        date: '2026-07-28',
        amount_paise: 420000,
        direction: 'debit',
        counterparty: 'Synthetic Supply Corp',
        reference_no: 'SYNTHCOMP999',
        record_kind: 'company_netbanking',
        workspace: 'Company',
        title: 'Synthetic Supply Corp',
      },
    ];

    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      statementRows,
      recordedTransactions,
    });

    expect(res.matched.map((m) => [m.statement_row.row_id, m.recorded.record_id])).toEqual([
      ['stmt-1', 'rec-1'],
      ['stmt-3', 'rec-2'],
    ]);
    expect(res.matched[0]?.score).toBe(100);
    expect(res.matched[1]?.date_diff_days).toBe(3);

    // stmt-2 (duplicate debit), stmt-4 (4d apart), stmt-7 (company record excluded) -> missing_receipt
    expect(res.missing_receipt.map((m) => m.statement_row.row_id)).toEqual([
      'stmt-2',
      'stmt-4',
      'stmt-7',
    ]);
    // stmt-5 (high-value >= ₹10,000) and stmt-6 (generic ATM WDL) -> unexplained_debit
    expect(res.unexplained_debit.map((u) => u.statement_row.row_id)).toEqual([
      'stmt-5',
      'stmt-6',
    ]);
    // rec-3 had no bank line within ±3d; rec-company-only was excluded by workspace isolation
    expect(res.unmatched_recorded.map((u) => u.recorded.record_id)).toEqual(['rec-3']);

    // Exact integer paise conservation
    expect(
      res.summary.matched_total_paise
      + res.summary.missing_receipt_total_paise
      + res.summary.unexplained_debit_total_paise,
    ).toBe(res.summary.statement_total_paise);
    expect(res.summary.statement_total_paise).toBe(3240075);
    expect(res.summary.recorded_count).toBe(3);
  });
});

describe('W2-3 Postgres 17 HTTP integration tests (/api/v1/finance/*)', () => {
  let db: TestDatabase;
  let appSql: Sql;

  beforeAll(async () => {
    db = await startTestDatabase();
    appSql = db.as('nambox_app');
    await createTenant(db.as('nambox_migrate'), TENANT_A, 'W2-3 Synthetic Tenant A');
    await createTenant(db.as('nambox_migrate'), TENANT_B, 'W2-3 Synthetic Tenant B');

    await withTenant(db.as('nambox_migrate'), TENANT_A, async (tx) => {
      await tx`
        INSERT INTO registries (tenant_id, registry)
        VALUES (${TENANT_A}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
        ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
      `;
    });

    // Seed synthetic canonical records for Tenant A
    await withTenant(appSql, TENANT_A, async (tx) => {
      // 1. Personal UPI inside FY2026-27
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Synthetic Coffee House · ₹450.50',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money', 'Personal'],
            upi_merchant: 'Synthetic Coffee House',
            upi_amount_inr: 450.5,
            upi_direction: 'debit',
            upi_category: 'Food & Dining',
            upi_note: '=Morning brew',
            upi_vpa: 'coffee@syntheticupi',
            upi_utr: 'SYNTHUTR2026050101',
            source_date: '2026-05-01',
            occurred_at: '2026-05-01T08:30:00.000Z',
          },
          body: 'Synthetic UPI alert',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      // 2. Personal UPI on Mar 31 2026 (FY2025-26 — must be excluded from FY2026-27)
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Prior FY Bakery · ₹200',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money', 'Personal'],
            upi_merchant: 'Prior FY Bakery',
            upi_amount_inr: 200,
            upi_direction: 'debit',
            source_date: '2026-03-31',
            occurred_at: '2026-03-31T08:30:00.000Z',
          },
          body: 'Prior FY UPI alert',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      // 3. Company NetBanking vendor bill inside FY2026-27 with PDF attachment
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Synthetic Cloud Infra Invoice',
            record_kind: 'company_netbanking',
            workspaces: ['Company'],
            tags: ['money', 'Bank-and-GST', 'Company'],
            counterparty: 'Synthetic Cloud Infra',
            purpose: 'Annual hosting',
            netbanking_rail: 'NEFT',
            netbanking_direction: 'debit',
            netbanking_amount_paise: 2360000,
            taxable_paise: 2000000,
            gst_paise: 360000,
            vendor_gstin: '99TESTG0000B2Z6',
            invoice_number: 'SYNTH-INV-2026-042',
            reference_no: 'SYNTHNEFT20260510',
            bank_name: 'Synthetic Bank',
            account_last4: '0000',
            ca_category: 'Invoices & Receipts',
            filed_filename: 'cloud-invoice.pdf',
            source_date: '2026-05-10',
            occurred_at: '2026-05-10T10:00:00.000Z',
          },
          body: 'Synthetic vendor bill',
          attachments: [{ attachment_id: 'att-synth-1', blob_sha256: 'b'.repeat(64) }],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      // 4. Company Subscription inside FY2026-27
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Synthetic Mail Relay Pro',
            record_kind: 'subscription',
            workspaces: ['Company'],
            tags: ['subscription'],
            subscription_service: 'Synthetic Mail Relay Pro',
            subscription_status: 'Active',
            subscription_cadence: 'monthly',
            subscription_amount: 999,
            subscription_currency: 'INR',
            next_renewal_date: '2026-06-01',
            manage_link: 'https://billing.example.invalid/manage',
            source_date: '2026-05-01',
            occurred_at: '2026-05-01T09:00:00.000Z',
          },
          body: 'Synthetic subscription',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      // 5. Canonical Accounting Deal inside FY2026-27
      await createRecord(tx, TENANT_A, {
        kind: 'deal',
        content: {
          fields: {
            title: 'Synthetic Annual License Deal',
            record_kind: 'deal',
            workspaces: ['Company'],
            tags: ['deal', 'zoho'],
            customer_name: 'Synthetic Client North',
            deal_stage: 'cost_receipt',
            sale_amount_paise: 5000000,
            vendor_cost_paise: 3200000,
            gst_fees_paise: 540000,
            net_margin_paise: 1260000,
            margin_percent_bps: 2520,
            invoice_number: 'SYNTH-DEAL-001',
            po_number: 'SYNTH-PO-001',
            zoho_filing_state: 'pending_approval',
            source_date: '2026-08-15',
            occurred_at: '2026-08-15T11:00:00.000Z',
          },
          body: 'Synthetic deal notes',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'zoho.deal_create',
      });

      // 6. PHI encrypted record in Personal — MUST NEVER leak into CA export or reconciliation
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Synthetic Patient Billing',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money', 'patient'],
            sensitivity: 'phi',
            upi_merchant: 'Synthetic Patient Clinic',
            upi_amount_paise: 77700,
            source_date: '2026-05-02',
            occurred_at: '2026-05-02T10:00:00.000Z',
          },
          body: 'Encrypted clinical note',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });
    });

    // Seed a record on Tenant B to verify strict tenant RLS isolation
    await withTenant(appSql, TENANT_B, async (tx) => {
      await createRecord(tx, TENANT_B, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Tenant B Secret UPI',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            upi_merchant: 'Tenant B Private Cafe',
            upi_amount_paise: 11100,
            source_date: '2026-05-03',
            occurred_at: '2026-05-03T10:00:00.000Z',
          },
          body: 'Tenant B alert',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });
    });
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('serves JSON preview and valid ZIP download with strict workspace, FY, PHI, and tenant isolation', async () => {
    const app = createApp({
      finance: { sql: appSql, tenantId: TENANT_A, clock: { now: () => FIXED_NOW } },
      secureCookies: false,
    });

    // Personal JSON export
    const personalRes = await app.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Personal&format=json');
    expect(personalRes.status).toBe(200);
    const personalBody = (await personalRes.json()) as {
      manifest: {
        fy: string;
        workspace: string;
        row_counts: Record<string, number>;
        totals_paise: Record<string, number>;
      };
      files: Record<string, string>;
    };
    expect(personalBody.manifest.fy).toBe('FY2026-27');
    expect(personalBody.manifest.row_counts.personal_upi).toBe(1);
    expect(personalBody.manifest.row_counts.company_netbanking).toBe(0);
    expect(personalBody.manifest.totals_paise.personal_upi_debit_paise).toBe(45050);
    expect(personalBody.files['personal-upi.csv']).toContain("'=Morning brew");
    expect(personalBody.files['personal-upi.csv']).not.toContain('Prior FY Bakery');
    expect(personalBody.files['personal-upi.csv']).not.toContain('Synthetic Patient Clinic');
    expect(personalBody.files['personal-upi.csv']).not.toContain('Tenant B Private Cafe');

    // Company ZIP download
    const zipRes = await app.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Company&format=zip');
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    expect(zipRes.headers.get('content-disposition')).toBe(
      'attachment; filename="nambox-ca-FY2026-27-company.zip"',
    );
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const extracted = parseStoreZip(zipBuf);
    expect([...extracted.keys()].sort()).toEqual([
      'accounting-deals.csv',
      'company-netbanking.csv',
      'file-index.csv',
      'manifest.json',
      'personal-upi.csv',
      'subscriptions.csv',
    ]);

    const manifest = JSON.parse(extracted.get('manifest.json')!.toString('utf8'));
    expect(manifest.row_counts).toEqual({
      personal_upi: 0,
      company_netbanking: 1,
      subscriptions: 1,
      accounting_deals: 1,
      file_index: 1,
    });
    expect(manifest.totals_paise.company_netbanking_debit_paise).toBe(2360000);
    expect(manifest.totals_paise.company_gst_paise).toBe(360000);
    expect(manifest.totals_paise.deals_net_margin_paise).toBe(1260000);
    expect(extracted.get('file-index.csv')!.toString('utf8')).toContain('2026-05-10 cloud-invoice.pdf');
    expect(extracted.get('company-netbanking.csv')!.toString('utf8')).not.toContain('Synthetic Coffee House');
  });

  it('reconciles bank statement rows against canonical Postgres records via POST /api/v1/finance/reconcile', async () => {
    const app = createApp({
      finance: { sql: appSql, tenantId: TENANT_A, clock: { now: () => FIXED_NOW } },
      secureCookies: false,
    });

    const res = await app.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        workspace: 'Personal',
        fy: 'FY2026-27',
        statement_rows: [
          {
            row_id: 'bank-1',
            date: '2026-05-02', // +1 day from 2026-05-01
            amount_paise: 45050,
            direction: 'debit',
            description: 'UPI/SYNTHUTR2026050101/Synthetic Coffee House',
            reference_no: 'SYNTHUTR2026050101',
          },
          {
            // Matches PHI record amount 77700, but PHI is excluded so must land in missing_receipt
            row_id: 'bank-2',
            date: '2026-05-02',
            amount_paise: 77700,
            direction: 'debit',
            description: 'UPI/Synthetic Pharmacy',
          },
          {
            // High-value unexplained debit
            row_id: 'bank-3',
            date: '2026-05-05',
            amount_paise: 1500000,
            direction: 'debit',
            description: 'NEFT/Unknown Transfer',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matched: Array<{ statement_row: { row_id: string }; score: number }>;
      missing_receipt: Array<{ statement_row: { row_id: string } }>;
      unexplained_debit: Array<{ statement_row: { row_id: string } }>;
      summary: Record<string, number>;
    };
    expect(body.matched).toHaveLength(1);
    expect(body.matched[0]?.statement_row.row_id).toBe('bank-1');
    expect(body.matched[0]?.score).toBeGreaterThanOrEqual(80);
    expect(body.missing_receipt.map((x) => x.statement_row.row_id)).toEqual(['bank-2']);
    expect(body.unexplained_debit.map((x) => x.statement_row.row_id)).toEqual(['bank-3']);
    expect(body.summary.statement_total_paise).toBe(45050 + 77700 + 1500000);
  });

  it('fails closed with 401 when auth is configured without a session and 422 on invalid parameters', async () => {
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT_A,
      rpID: 'example.invalid',
      expectedOrigin: 'https://example.invalid',
    });
    const guardedApp = createApp({
      auth,
      finance: { sql: appSql, tenantId: TENANT_A },
      secureCookies: false,
    });

    const unauthExport = await guardedApp.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Personal');
    expect(unauthExport.status).toBe(401);

    const unauthRecon = await guardedApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ workspace: 'Personal', statement_rows: [] }),
    });
    expect(unauthRecon.status).toBe(401);

    // Validation failures (422)
    const openApp = createApp({
      finance: { sql: appSql, tenantId: TENANT_A },
      secureCookies: false,
    });

    const badFy = await openApp.request('/api/v1/finance/ca-export?fy=FY2026-29&workspace=Personal');
    expect(badFy.status).toBe(422);

    const badFmt = await openApp.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Personal&format=xlsx');
    expect(badFmt.status).toBe(422);

    const badFloatPaise = await openApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        workspace: 'Personal',
        statement_rows: [
          { date: '2026-05-01', amount_paise: 450.5, description: 'Float not allowed' },
        ],
      }),
    });
    expect(badFloatPaise.status).toBe(422);

    const badDate = await openApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        workspace: 'Personal',
        statement_rows: [
          { date: '2026-02-30', amount_paise: 10000, description: 'Impossible date' },
        ],
      }),
    });
    expect(badDate.status).toBe(422);

    const crossWs = await openApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        workspace: 'Personal',
        statement_rows: [
          { date: '2026-05-01', amount_paise: 10000, description: 'Cross ws', workspace: 'Company' },
        ],
      }),
    });
    expect(crossWs.status).toBe(422);

    // Malformed JSON -> 400
    const badJson = await openApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);

    // Unconfigured finance deps -> 501 not_built
    const unconfiguredApp = createApp({ finance: {}, secureCookies: false });
    const unconfExport = await unconfiguredApp.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Personal');
    expect(unconfExport.status).toBe(501);
    const unconfRecon = await unconfiguredApp.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ workspace: 'Personal', statement_rows: [] }),
    });
    expect(unconfRecon.status).toBe(501);
  });

  it('sets no-store/nosniff headers on JSON responses and excludes held/classified/fields_enc records in Postgres', async () => {
    // Seed records with held=true, patient_classified='true', telemetry_excluded=true, and fields_enc != NULL
    const encBase = await withTenant(appSql, TENANT_A, async (tx) => {
      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Held Boolean Record',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            held: true,
            upi_merchant: 'Held Boolean Merchant',
            upi_amount_paise: 31100,
            source_date: '2026-06-01',
          },
          body: 'Synthetic held record',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Patient Classified Record',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            patient_classified: 'true',
            upi_merchant: 'Patient Classified Merchant',
            upi_amount_paise: 32200,
            source_date: '2026-06-02',
          },
          body: 'Synthetic classified record',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      await createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Telemetry Excluded Record',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            telemetry_excluded: true,
            upi_merchant: 'Telemetry Excluded Merchant',
            upi_amount_paise: 33300,
            source_date: '2026-06-03',
          },
          body: 'Synthetic telemetry-excluded record',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });

      // Record with fields_enc populated via changeRecord (even if sensitivity is 'normal')
      return createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Encrypted Fields Record',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            upi_merchant: 'Encrypted Fields Merchant',
            upi_amount_paise: 34400,
            source_date: '2026-06-04',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      });
    });

    await withTenant(appSql, TENANT_A, async (tx) => {
      await changeRecord(tx, TENANT_A, {
        recordId: encBase.recordId,
        baseVersionId: encBase.versionId,
        content: {
          fields: {
            title: 'Encrypted Fields Record',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money'],
            upi_merchant: 'Encrypted Fields Merchant',
            upi_amount_paise: 34400,
            source_date: '2026-06-04',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.encrypt',
        encrypted: {
          fieldsEnc: { v: 1, alg: 'aes-256-gcm', ct: 'synthetic-ciphertext' },
          bodyEnc: Buffer.from('synthetic-encrypted-body'),
          sensitivity: 'normal',
        },
      });
    });

    const app = createApp({
      finance: { sql: appSql, tenantId: TENANT_A, clock: { now: () => FIXED_NOW } },
      secureCookies: false,
    });

    const exportRes = await app.request('/api/v1/finance/ca-export?fy=FY2026-27&workspace=Personal&format=json');
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('cache-control')).toBe('no-store');
    expect(exportRes.headers.get('x-content-type-options')).toBe('nosniff');
    const exportBody = (await exportRes.json()) as { files: Record<string, string> };
    const upiCsv = exportBody.files['personal-upi.csv'] ?? '';
    expect(upiCsv).not.toContain('Held Boolean Merchant');
    expect(upiCsv).not.toContain('Patient Classified Merchant');
    expect(upiCsv).not.toContain('Telemetry Excluded Merchant');
    expect(upiCsv).not.toContain('Encrypted Fields Merchant');

    const reconRes = await app.request('/api/v1/finance/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        workspace: 'Personal',
        fy: 'FY2026-27',
        statement_rows: [
          { row_id: 'enc-check', date: '2026-06-04', amount_paise: 34400, description: 'Encrypted Fields Merchant' },
        ],
      }),
    });
    expect(reconRes.status).toBe(200);
    expect(reconRes.headers.get('cache-control')).toBe('no-store');
    expect(reconRes.headers.get('x-content-type-options')).toBe('nosniff');
    const reconBody = (await reconRes.json()) as {
      matched: unknown[];
      missing_receipt: Array<{ statement_row: { row_id: string } }>;
      summary: { truncated: boolean };
    };
    expect(reconBody.matched).toHaveLength(0);
    expect(reconBody.missing_receipt.map((x) => x.statement_row.row_id)).toEqual(['enc-check']);
    expect(reconBody.summary.truncated).toBe(false);
  });

  it('paginates canonical finance records newest-first via keyset cursor in a REPEATABLE READ READ ONLY snapshot and reports truncation cleanly', async () => {
    const txMeta = await withTenant(
      appSql,
      TENANT_A,
      async (tx) => {
        const [row] = await tx<{ iso: string; ro: string }[]>`
          SELECT current_setting('transaction_isolation') AS iso,
                 current_setting('transaction_read_only') AS ro
        `;
        return row!;
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    expect(txMeta).toEqual({ iso: 'repeatable read', ro: 'on' });

    const allFull = await loadCanonicalFinanceRecordsFromDb(appSql, TENANT_A);
    expect(allFull.truncated).toBe(false);
    expect(allFull.records.length).toBeGreaterThanOrEqual(5);

    // Multi-page keyset pagination (pageSize: 2) returns the exact same complete newest-first set
    const paginated = await loadCanonicalFinanceRecordsFromDb(appSql, TENANT_A, { pageSize: 2 });
    expect(paginated.truncated).toBe(false);
    expect(paginated.records.map((r) => r.id)).toEqual(allFull.records.map((r) => r.id));

    // Truncation detection when maxRecords < total rows
    const capped = await loadCanonicalFinanceRecordsFromDb(appSql, TENANT_A, { maxRecords: 2, pageSize: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.records).toHaveLength(2);
    expect(capped.records.map((r) => r.id)).toEqual(allFull.records.slice(0, 2).map((r) => r.id));

    // Propagated into CA export manifest
    const pack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Personal',
      records: capped.records,
      generatedAt: FIXED_NOW,
      truncated: capped.truncated,
    });
    expect(pack.manifest.truncated).toBe(true);
  });
});

describe('W2-3 Review regression tests (security, file-index, reconciliation, performance)', () => {
  it('excludes held/patient_classified/telemetry_excluded/classified/fields_enc in TS and enforces BigInt overflow protection', () => {
    const base: CaExportRowRecord = {
      id: '0190f000-0000-7000-8000-000000009001',
      kind: 'mail',
      record_kind: 'upi_transaction',
      sensitivity: 'normal',
      fields: {},
      attachments: [],
      workspaces: ['Personal'],
      tags: ['money'],
      source_date: '2026-05-01',
      occurred_at: '2026-05-01T10:00:00.000Z',
      version_created_at: '2026-05-01T10:00:00.000Z',
    };
    expect(isExcludedFromCaExport({ ...base, fields: { held: true } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, fields: { patient_classified: true } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, fields: { patient_classified: 'true' } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, fields: { telemetry_excluded: 'true' } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, fields: { classified: 'true' } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, fields_enc: { ct: 'x' } })).toBe(true);
    expect(isExcludedFromCaExport({ ...base, body_enc: Buffer.from('x') })).toBe(true);

    expect(sumPaiseSafe([100, 250, -50])).toBe(300);
    expect(() => sumPaiseSafe([Number.MAX_SAFE_INTEGER, 1])).toThrow(/safe integer range/);
  });

  it('includes subscription attachments in file-index, excludes arbitrary non-financial mail, skips nameless attachments, and handles lowercase cancelled subscriptions', () => {
    const records: CaExportRowRecord[] = [
      // In-FY subscription with attachment -> MUST appear in subscriptions.csv AND file-index.csv
      {
        id: '0190f000-0000-7000-8000-000000009101',
        kind: 'mail',
        record_kind: 'subscription',
        sensitivity: 'normal',
        fields: {
          title: 'Synthetic Pro Suite',
          subscription_service: 'Synthetic Pro Suite',
          subscription_status: 'Active',
          subscription_amount_paise: 120000,
          subscription_currency: 'INR',
          source_date: '2026-05-12',
        },
        attachments: [{ name: 'pro-suite-receipt.pdf', sha256: 'c'.repeat(64) }],
        workspaces: ['Company'],
        tags: ['subscription'],
        source_date: '2026-05-12',
        occurred_at: '2026-05-12T10:00:00.000Z',
        version_created_at: '2026-05-12T10:00:00.000Z',
      },
      // Lowercase 'cancelled' subscription must NOT be added to subscriptions_inr_paise
      {
        id: '0190f000-0000-7000-8000-000000009102',
        kind: 'mail',
        record_kind: 'subscription',
        sensitivity: 'normal',
        fields: {
          title: 'Synthetic Old Tool',
          subscription_service: 'Synthetic Old Tool',
          subscription_status: 'cancelled',
          subscription_amount_paise: 50000,
          subscription_currency: 'INR',
          source_date: '2026-05-13',
        },
        attachments: [],
        workspaces: ['Company'],
        tags: ['subscription'],
        source_date: '2026-05-13',
        occurred_at: '2026-05-13T10:00:00.000Z',
        version_created_at: '2026-05-13T10:00:00.000Z',
      },
      // Arbitrary non-financial mail with attachment -> MUST NOT appear in file-index.csv
      {
        id: '0190f000-0000-7000-8000-000000009103',
        kind: 'mail',
        record_kind: 'general',
        sensitivity: 'normal',
        fields: {
          title: 'Synthetic Newsletter',
          source_date: '2026-05-14',
        },
        attachments: [{ name: 'brochure.pdf', sha256: 'd'.repeat(64) }],
        workspaces: ['Company'],
        tags: ['newsletter'],
        source_date: '2026-05-14',
        occurred_at: '2026-05-14T10:00:00.000Z',
        version_created_at: '2026-05-14T10:00:00.000Z',
      },
      // Financial record with nameless attachment (no name/filename/filed_filename) -> MUST NOT synthesize `${title}.pdf`
      {
        id: '0190f000-0000-7000-8000-000000009104',
        kind: 'mail',
        record_kind: 'company_netbanking',
        sensitivity: 'normal',
        fields: {
          title: 'Nameless Bill',
          counterparty: 'Synthetic Vendor Nameless',
          netbanking_amount_paise: 100000,
          source_date: '2026-05-15',
        },
        attachments: [{ attachment_id: 'att-nameless', blob_sha256: 'e'.repeat(64) }],
        workspaces: ['Company'],
        tags: ['money'],
        source_date: '2026-05-15',
        occurred_at: '2026-05-15T10:00:00.000Z',
        version_created_at: '2026-05-15T10:00:00.000Z',
      },
    ];

    const pack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Company',
      records,
      generatedAt: FIXED_NOW,
    });

    expect(pack.manifest.totals_paise.subscriptions_inr_paise).toBe(120000);
    expect(pack.rows.file_index.map((r) => r.filed_filename)).toEqual(['2026-05-12 pro-suite-receipt.pdf']);
  });

  it('scopes statement_rows to FY, prioritizes degree-1 rows on ties, flags generic narrations, handles empty upi_utr fallback, and stays fast on large equal-amount sets', () => {
    // 1. Empty string upi_utr falls back to reference_no
    const extracted = extractRecordedTransactions({
      workspace: 'Personal',
      fy: 'FY2026-27',
      records: [
        {
          id: '0190f000-0000-7000-8000-000000009201',
          kind: 'mail',
          record_kind: 'upi_transaction',
          sensitivity: 'normal',
          fields: {
            upi_merchant: 'Synthetic Diner',
            upi_amount_paise: 25000,
            upi_utr: '   ',
            reference_no: 'FALLBACKREF123',
            source_date: '2026-06-10',
          },
          attachments: [],
          workspaces: ['Personal'],
          tags: ['money'],
          source_date: '2026-06-10',
          occurred_at: '2026-06-10T10:00:00.000Z',
          version_created_at: '2026-06-10T10:00:00.000Z',
        },
      ],
    });
    expect(extracted[0]?.reference_no).toBe('FALLBACKREF123');

    // 2. FY scoping skips out-of-FY statement rows + generic narrations land in unexplained_debit
    // 3. Degree-1 tie-breaking: bank-multi matches rec-1 & rec-2 equally (same day, same amount),
    //    while bank-single ONLY matches rec-1 -> bank-single must get rec-1 and bank-multi gets rec-2!
    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      statementRows: [
        { row_id: 'out-of-fy', date: '2026-03-30', amount_paise: 10000, direction: 'debit', description: 'Prior Year Store', reference_no: null },
        { row_id: 'bank-multi', date: '2026-08-10', amount_paise: 50000, direction: 'debit', description: 'Synthetic Shop', reference_no: null },
        { row_id: 'bank-single', date: '2026-08-10', amount_paise: 50000, direction: 'debit', description: 'Synthetic Shop', reference_no: null },
        { row_id: 'gen-1', date: '2026-08-12', amount_paise: 15000, direction: 'debit', description: 'Unknown debit', reference_no: null },
        { row_id: 'gen-2', date: '2026-08-13', amount_paise: 15000, direction: 'debit', description: 'Misc transfer', reference_no: null },
        { row_id: 'gen-3', date: '2026-08-14', amount_paise: 15000, direction: 'debit', description: 'POS purchase', reference_no: null },
      ],
      recordedTransactions: [
        {
          record_id: 'rec-1',
          date: '2026-08-10',
          amount_paise: 50000,
          direction: 'debit',
          counterparty: 'Synthetic Shop',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Shop',
        },
        {
          record_id: 'rec-2',
          date: '2026-08-13', // +3d from Aug 10
          amount_paise: 50000,
          direction: 'debit',
          counterparty: 'Synthetic Shop',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Shop',
        },
      ],
    });

    expect(res.summary.skipped_out_of_fy_count).toBe(1);
    expect(res.matched).toHaveLength(2);
    expect(res.unexplained_debit.map((u) => u.statement_row.row_id)).toEqual(['gen-1', 'gen-2', 'gen-3']);
    expect(res.missing_receipt).toHaveLength(0);

    // 4. Degree-1 explicit starvation check:
    //    rec-shared (Sep 04), rec-alt (Sep 07)
    //    bank-A (Sep 05, idx 0) -> 1d from rec-shared & 2d from rec-alt (degree 2)
    //    bank-B (Sep 03, idx 1) -> 1d from rec-shared & 4d from rec-alt (degree 1, outside ±3d)
    //    Without degree-1 priority, bank-A would take rec-shared and starve bank-B!
    const tieRes = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      dateWindowDays: 3,
      statementRows: [
        { row_id: 'bank-A', date: '2026-09-05', amount_paise: 30000, direction: 'debit', description: 'Synthetic Mart', reference_no: null },
        { row_id: 'bank-B', date: '2026-09-03', amount_paise: 30000, direction: 'debit', description: 'Synthetic Mart', reference_no: null },
      ],
      recordedTransactions: [
        {
          record_id: 'rec-shared',
          date: '2026-09-04',
          amount_paise: 30000,
          direction: 'debit',
          counterparty: 'Synthetic Mart',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Mart',
        },
        {
          record_id: 'rec-alt',
          date: '2026-09-07',
          amount_paise: 30000,
          direction: 'debit',
          counterparty: 'Synthetic Mart',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Mart',
        },
      ],
    });
    expect(tieRes.matched.map((m) => [m.statement_row.row_id, m.recorded.record_id])).toEqual([
      ['bank-B', 'rec-shared'],
      ['bank-A', 'rec-alt'],
    ]);

    // 5. Full 1-to-1 matching on 500 equal-amount same-day lines (unique descriptions AND identical descriptions)
    const manyStmt: BankStatementRow[] = Array.from({ length: 500 }, (_, i) => ({
      row_id: `perf-b-${i}`,
      date: '2026-10-01',
      amount_paise: 10000,
      direction: 'debit',
      description: `Synthetic Coffee ${i}`,
      reference_no: null,
    }));
    const manyRec: RecordedTransaction[] = Array.from({ length: 500 }, (_, i) => ({
      record_id: `perf-r-${i}`,
      date: '2026-10-01',
      amount_paise: 10000,
      direction: 'debit',
      counterparty: `Synthetic Coffee ${i}`,
      reference_no: null,
      record_kind: 'upi_transaction',
      workspace: 'Personal',
      title: `Synthetic Coffee ${i}`,
    }));
    const t0 = performance.now();
    const perfRes = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      statementRows: manyStmt,
      recordedTransactions: manyRec,
    });
    const elapsedMs = performance.now() - t0;
    expect(perfRes.matched.length).toBe(500);
    expect(perfRes.missing_receipt.length).toBe(0);
    expect(perfRes.unmatched_recorded.length).toBe(0);
    expect(elapsedMs).toBeLessThan(1000);

    // 5b. 500 completely identical-description same-day lines must also match 500/500 in O(N) time
    const identStmt: BankStatementRow[] = Array.from({ length: 500 }, (_, i) => ({
      row_id: `ident-b-${i}`,
      date: '2026-10-02',
      amount_paise: 10000,
      direction: 'debit',
      description: 'Synthetic Identical Cafe',
      reference_no: null,
    }));
    const identRec: RecordedTransaction[] = Array.from({ length: 500 }, (_, i) => ({
      record_id: `ident-r-${i}`,
      date: '2026-10-02',
      amount_paise: 10000,
      direction: 'debit',
      counterparty: 'Synthetic Identical Cafe',
      reference_no: null,
      record_kind: 'upi_transaction',
      workspace: 'Personal',
      title: 'Synthetic Identical Cafe',
    }));
    const t1 = performance.now();
    const identRes = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      statementRows: identStmt,
      recordedTransactions: identRec,
    });
    expect(identRes.matched.length).toBe(500);
    expect(identRes.missing_receipt.length).toBe(0);
    expect(identRes.unmatched_recorded.length).toBe(0);
    expect(performance.now() - t1).toBeLessThan(1000);
  });

  it('does not substitute next_renewal_date as document_date for prior-FY subscription attachments', () => {
    const records: CaExportRowRecord[] = [
      {
        id: '0190f000-0000-7000-8000-000000009301',
        kind: 'mail',
        record_kind: 'subscription',
        sensitivity: 'normal',
        fields: {
          title: 'Synthetic Prior-Year Plan',
          subscription_service: 'Synthetic Prior-Year Plan',
          subscription_status: 'Active',
          subscription_amount_paise: 99900,
          subscription_currency: 'INR',
          source_date: '2025-05-12',
          next_renewal_date: '2026-05-12',
        },
        attachments: [{ name: 'receipt.pdf', sha256: 'f'.repeat(64) }],
        workspaces: ['Company'],
        tags: ['subscription'],
        source_date: '2025-05-12',
        occurred_at: '2025-05-12T10:00:00.000Z',
        version_created_at: '2025-05-12T10:00:00.000Z',
      },
    ];

    const pack = buildCaExportPack({
      fy: 'FY2026-27',
      workspace: 'Company',
      records,
      generatedAt: FIXED_NOW,
    });
    expect(pack.rows.subscriptions).toHaveLength(1);
    expect(pack.rows.subscriptions[0]?.service_name).toBe('Synthetic Prior-Year Plan');
    expect(pack.rows.file_index).toHaveLength(0);
  });

  it('preserves non-Latin (Devanagari) narrations and awards counterparty similarity bonus on non-Latin names', () => {
    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      statementRows: [
        // Below-threshold debit with Devanagari narration and no matching record -> missing_receipt (NOT unexplained_debit!)
        {
          row_id: 'dev-unmatched',
          date: '2026-06-15',
          amount_paise: 35000,
          direction: 'debit',
          description: 'किराना दुकान',
          reference_no: null,
        },
        // Matching Devanagari counterparty -> should receive +15 counterparty bonus (40 + 30 + 15 = 85)
        {
          row_id: 'dev-matched',
          date: '2026-06-16',
          amount_paise: 48000,
          direction: 'debit',
          description: 'किराना दुकान',
          reference_no: null,
        },
      ],
      recordedTransactions: [
        {
          record_id: 'rec-dev-1',
          date: '2026-06-16',
          amount_paise: 48000,
          direction: 'debit',
          counterparty: 'किराना दुकान',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'किराना दुकान',
        },
      ],
    });

    expect(res.unexplained_debit).toHaveLength(0);
    expect(res.missing_receipt.map((m) => m.statement_row.row_id)).toEqual(['dev-unmatched']);
    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]?.statement_row.row_id).toBe('dev-matched');
    expect(res.matched[0]?.score).toBe(85);
    expect(res.matched[0]?.reason).toContain('counterparty match');
  });

  it('matches FY-boundary bank line (2026-04-01) against adjacent-FY receipt (2026-03-31) without leaking unmatched prior-FY receipts', () => {
    const extracted = extractRecordedTransactions({
      workspace: 'Personal',
      fy: 'FY2026-27',
      dateWindowDays: 3,
      records: [
        {
          id: '0190f000-0000-7000-8000-000000009401',
          kind: 'mail',
          record_kind: 'upi_transaction',
          sensitivity: 'normal',
          fields: {
            upi_merchant: 'Synthetic Boundary Cafe',
            upi_amount_paise: 42000,
            source_date: '2026-03-31',
          },
          attachments: [],
          workspaces: ['Personal'],
          tags: ['money'],
          source_date: '2026-03-31',
          occurred_at: '2026-03-31T15:00:00.000Z',
          version_created_at: '2026-03-31T15:00:00.000Z',
        },
        {
          id: '0190f000-0000-7000-8000-000000009402',
          kind: 'mail',
          record_kind: 'upi_transaction',
          sensitivity: 'normal',
          fields: {
            upi_merchant: 'Unmatched Prior-FY Cafe',
            upi_amount_paise: 19000,
            source_date: '2026-03-30',
          },
          attachments: [],
          workspaces: ['Personal'],
          tags: ['money'],
          source_date: '2026-03-30',
          occurred_at: '2026-03-30T15:00:00.000Z',
          version_created_at: '2026-03-30T15:00:00.000Z',
        },
      ],
    });
    expect(extracted).toHaveLength(2);

    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      dateWindowDays: 3,
      statementRows: [
        {
          row_id: 'apr-1-line',
          date: '2026-04-01',
          amount_paise: 42000,
          direction: 'debit',
          description: 'UPI/Synthetic Boundary Cafe',
          reference_no: null,
        },
      ],
      recordedTransactions: extracted,
    });

    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]?.statement_row.row_id).toBe('apr-1-line');
    expect(res.matched[0]?.recorded.date).toBe('2026-03-31');
    expect(res.matched[0]?.date_diff_days).toBe(1);
    // Unmatched 2026-03-30 receipt from prior FY must NOT leak into FY2026-27 unmatched_recorded
    expect(res.unmatched_recorded).toHaveLength(0);
    expect(res.missing_receipt).toHaveLength(0);
  });

  it('preserves strict score ordering in large buckets (>64 rows): same-day counterparty (85) beats +3d reference match (77)', () => {
    // 70 rows in the same (debit, 50000) bucket -> 70 * 70 = 4900 > 4096 (triggers Case B large-bucket matcher)
    const paddingStmt: BankStatementRow[] = Array.from({ length: 69 }, (_, i) => ({
      row_id: `pad-b-${i}`,
      date: '2026-07-01',
      amount_paise: 50000,
      direction: 'debit',
      description: `Synthetic Filler Store ${i}`,
      reference_no: null,
    }));
    const paddingRec: RecordedTransaction[] = Array.from({ length: 68 }, (_, i) => ({
      record_id: `pad-r-${i}`,
      date: '2026-07-01',
      amount_paise: 50000,
      direction: 'debit',
      counterparty: `Synthetic Filler Store ${i}`,
      reference_no: null,
      record_kind: 'upi_transaction',
      workspace: 'Personal',
      title: `Synthetic Filler Store ${i}`,
    }));

    // Target Sept 5 statement has BOTH:
    //  - rec-same-day-cp (Sept 5, same counterparty, null ref) -> score 85
    //  - rec-sep8-ref    (Sept 8, +3d, matching ref, different counterparty) -> score 77
    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      dateWindowDays: 3,
      statementRows: [
        ...paddingStmt,
        {
          row_id: 'stmt-sep5-target',
          date: '2026-09-05',
          amount_paise: 50000,
          direction: 'debit',
          description: 'Synthetic Corner Bakery',
          reference_no: 'REFSEP8MATCH99',
        },
      ],
      recordedTransactions: [
        ...paddingRec,
        {
          record_id: 'rec-sep8-ref',
          date: '2026-09-08',
          amount_paise: 50000,
          direction: 'debit',
          counterparty: 'Completely Different Vendor',
          reference_no: 'REFSEP8MATCH99',
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Completely Different Vendor',
        },
        {
          record_id: 'rec-same-day-cp',
          date: '2026-09-05',
          amount_paise: 50000,
          direction: 'debit',
          counterparty: 'Synthetic Corner Bakery',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Corner Bakery',
        },
      ],
    });

    const targetMatch = res.matched.find((m) => m.statement_row.row_id === 'stmt-sep5-target');
    expect(targetMatch).toBeDefined();
    expect(targetMatch?.recorded.record_id).toBe('rec-same-day-cp');
    expect(targetMatch?.score).toBe(85);
  });

  it('preserves constrained-row priority in large buckets (>64 rows): Sept 5 before Sept 3 still matches both Sept 3<->Sept 4 and Sept 5<->Sept 7', () => {
    // 70 rows in the same (debit, 30000) bucket -> 70 * 70 = 4900 > 4096 (triggers Case B large-bucket matcher)
    const paddingStmt: BankStatementRow[] = Array.from({ length: 68 }, (_, i) => ({
      row_id: `pad2-b-${i}`,
      date: '2026-07-10',
      amount_paise: 30000,
      direction: 'debit',
      description: `Synthetic Pad Shop ${i}`,
      reference_no: null,
    }));
    const paddingRec: RecordedTransaction[] = Array.from({ length: 68 }, (_, i) => ({
      record_id: `pad2-r-${i}`,
      date: '2026-07-10',
      amount_paise: 30000,
      direction: 'debit',
      counterparty: `Synthetic Pad Shop ${i}`,
      reference_no: null,
      record_kind: 'upi_transaction',
      workspace: 'Personal',
      title: `Synthetic Pad Shop ${i}`,
    }));

    // Sept 5 listed BEFORE Sept 3, with receipts on Sept 4 and Sept 7 (same amount & counterparty, null refs)
    const res = reconcileBankStatement({
      workspace: 'Personal',
      fy: 'FY2026-27',
      dateWindowDays: 3,
      statementRows: [
        {
          row_id: 'stmt-sep5',
          date: '2026-09-05',
          amount_paise: 30000,
          direction: 'debit',
          description: 'Synthetic Mart Alpha',
          reference_no: null,
        },
        {
          row_id: 'stmt-sep3',
          date: '2026-09-03',
          amount_paise: 30000,
          direction: 'debit',
          description: 'Synthetic Mart Alpha',
          reference_no: null,
        },
        ...paddingStmt,
      ],
      recordedTransactions: [
        {
          record_id: 'rec-sep4',
          date: '2026-09-04',
          amount_paise: 30000,
          direction: 'debit',
          counterparty: 'Synthetic Mart Alpha',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Mart Alpha',
        },
        {
          record_id: 'rec-sep7',
          date: '2026-09-07',
          amount_paise: 30000,
          direction: 'debit',
          counterparty: 'Synthetic Mart Alpha',
          reference_no: null,
          record_kind: 'upi_transaction',
          workspace: 'Personal',
          title: 'Synthetic Mart Alpha',
        },
        ...paddingRec,
      ],
    });

    expect(res.matched).toHaveLength(70);
    expect(res.missing_receipt).toHaveLength(0);
    expect(res.unmatched_recorded).toHaveLength(0);
    const sep3Match = res.matched.find((m) => m.statement_row.row_id === 'stmt-sep3');
    const sep5Match = res.matched.find((m) => m.statement_row.row_id === 'stmt-sep5');
    expect(sep3Match?.recorded.record_id).toBe('rec-sep4');
    expect(sep5Match?.recorded.record_id).toBe('rec-sep7');
  });
});

