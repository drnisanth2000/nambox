// D3 acceptance: PDF filing proposals, server-side parsing with pdfjs-dist, Downloads/Desktop ban,
// password-protected PDFs ("date set after unlock"), and zero persistence of PDF bytes.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { buildFixtures } from '../../../web/src/api/standin/fixtures.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { PretendMailbox, syntheticMail } from '../mail/in/fixtures/pretendMailbox.js';
import { MailImporter } from '../mail/in/import.js';
import { ServerApi } from '../records/ServerApi.js';
import { makePasswordPdf, makeSyntheticPdf } from './fixtures/syntheticPdfs.js';
import {
  createGmailAttachmentFetcher,
  isForbiddenPdfFolder,
  proposePdfFiling,
  type PdfFilingRule,
} from './index.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function seedWorld(
  attachment: { name: string; bytes: Buffer },
  subject = 'Monthly bank statement',
  gate: () => 'ordinary' | 'patient' | 'unsure' = () => 'ordinary',
) {
  tenants += 1;
  const tenant = `0190d300-0000-7000-8000-${tenants.toString(16).padStart(12, '0')}`;
  const owner = db.as('nambox_migrate');
  await createTenant(owner, tenant, `PDF tenant ${tenants}`);
  const fixtures = await buildFixtures(systemClock.now());
  await withTenant(owner, tenant, (tx) =>
    tx`INSERT INTO registries (tenant_id, registry) VALUES (${tenant}, ${JSON.stringify(fixtures.registry)}::text::jsonb)`);

  const box = new PretendMailbox();
  box.deliver(
    'INBOX',
    syntheticMail(1, {
      subject,
      body: 'Please see attached PDF.',
      attachment: { name: attachment.name, type: 'application/pdf', bytes: attachment.bytes },
    }),
  );

  await new MailImporter({ sql: app, tenantId: tenant, client: box, gate }).importUnread();
  const [row] = await withTenant(app, tenant, (tx) => tx<{ id: string }[]>`
    SELECT id FROM records WHERE kind = 'mail' LIMIT 1`);
  const api = new ServerApi({ sql: app, tenantId: tenant, clock: systemClock });
  const mail = await api.getRecord(row!.id);
  return { tenant, box, api, mail };
}

const RULES: PdfFilingRule[] = [
  { name: 'Bank statements', folder: 'Finance/Statements', match: { subjectIncludes: 'statement' } },
  { name: 'Vendor invoices', folder: 'Company/Invoices', match: { attachmentIncludes: 'invoice' } },
];

describe('PDF proposals and server-side parsing (D3)', () => {
  it('parses an unprotected statement PDF into yyyy-mm-dd_content-name.pdf and a short summary', async () => {
    const pdfBytes = makeSyntheticPdf([
      'Horizon Bank Statement',
      'Statement Date: 2026-11-30',
      'Closing balance: [AMOUNT]',
    ]);
    const w = await seedWorld({ name: 'statement.pdf', bytes: pdfBytes });

    // Import kept only metadata (name, size, type) — zero bytes in Postgres.
    const atts = w.mail.current.fields.attachments as { name: string; size: number; type: string }[];
    expect(atts).toEqual([{ name: 'statement.pdf', size: pdfBytes.length, type: 'application/pdf' }]);
    const [verRow] = await withTenant(app, w.tenant, (tx) => tx<{ attachments: unknown[] }[]>`
      SELECT attachments FROM record_versions WHERE id = ${w.mail.current.id}`);
    expect(verRow!.attachments).toEqual([]);

    const fetcher = createGmailAttachmentFetcher(w.box);
    const opensBefore = w.box.opens.length;
    const results = await proposePdfFiling({
      api: w.api,
      mail: w.mail,
      fetcher,
      rules: RULES,
      defaultFolder: 'Archive/PDFs',
      idempotencyKeyPrefix: 'pdf-1',
    });

    expect(w.box.opens.length).toBe(opensBefore + 1);
    expect(w.box.opens.at(-1)?.readOnly).toBe(true);
    expect(results).toHaveLength(1);
    const { proposal, parsed } = results[0]!;
    expect(parsed.passwordProtected).toBe(false);
    expect(proposal.action_type).toBe('pdf.file');
    expect(proposal.params).toMatchObject({
      mail_id: w.mail.id,
      attachment_name: 'statement.pdf',
      folder: 'Finance/Statements',
      naming: 'iso_date_content',
      file_name: '2026-11-30_horizon-bank-statement.pdf',
      password_protected: false,
    });
    expect(proposal.rationale).toContain('Horizon Bank Statement');
    expect(proposal.rationale).toContain('Closing balance: [AMOUNT]');

    // Prove raw PDF bytes were never written to Postgres.
    const serialized = await withTenant(app, w.tenant, async (tx) => {
      const rows = await tx<{ dump: string }[]>`
        SELECT (
          (SELECT coalesce(string_agg(v.fields::text || v.body || v.attachments::text, ''), '') FROM record_versions v) ||
          (SELECT coalesce(string_agg(a.params::text || a.rationale, ''), '') FROM action_proposals a) ||
          (SELECT coalesce(string_agg(coalesce(e.reason, '') || coalesce(e.receipt::text, ''), ''), '') FROM audit_events e)
        ) AS dump`;
      return rows[0]!.dump;
    });
    expect(serialized).not.toContain('%PDF-');
    expect(serialized).not.toContain('endobj');
  });

  it('never proposes Downloads or Desktop', async () => {
    expect(isForbiddenPdfFolder('Downloads')).toBe(true);
    expect(isForbiddenPdfFolder('~/Downloads/Bills')).toBe(true);
    expect(isForbiddenPdfFolder('/Users/owner/Desktop')).toBe(true);
    expect(isForbiddenPdfFolder('Finance/Statements')).toBe(false);

    const pdfBytes = makeSyntheticPdf(['Vendor Invoice', 'Date: 05 Dec 2026']);
    const w = await seedWorld({ name: 'bill.pdf', bytes: pdfBytes }, 'Plain email');

    await expect(
      proposePdfFiling({
        api: w.api,
        mail: w.mail,
        fetcher: createGmailAttachmentFetcher(w.box),
        rules: [{ name: 'Bad rule', folder: '~/Downloads', match: { attachmentIncludes: 'bill' } }],
        defaultFolder: 'Finance/Misc',
        idempotencyKeyPrefix: 'pdf-bad-folder',
      }),
    ).rejects.toThrow(/Downloads and Desktop/);

    await expect(
      proposePdfFiling({
        api: w.api,
        mail: w.mail,
        fetcher: createGmailAttachmentFetcher(w.box),
        rules: [],
        defaultFolder: 'Desktop',
        idempotencyKeyPrefix: 'pdf-bad-default',
      }),
    ).rejects.toThrow(/Downloads and Desktop/);
  });

  it('marks a password-protected PDF as "date set after unlock" with file_name: null', async () => {
    const lockedBytes = makePasswordPdf();
    const w = await seedWorld({ name: 'locked-invoice.pdf', bytes: lockedBytes }, 'Protected invoice');

    const results = await proposePdfFiling({
      api: w.api,
      mail: w.mail,
      fetcher: createGmailAttachmentFetcher(w.box),
      rules: RULES,
      defaultFolder: 'Finance/Misc',
      idempotencyKeyPrefix: 'pdf-locked',
    });

    expect(results).toHaveLength(1);
    const { proposal, parsed } = results[0]!;
    expect(parsed.passwordProtected).toBe(true);
    expect(proposal.params).toMatchObject({
      attachment_name: 'locked-invoice.pdf',
      folder: 'Company/Invoices',
      naming: 'iso_date_content',
      file_name: null,
      password_protected: true,
    });
    expect(typeof proposal.params.attachment_hash).toBe('string');
    expect((proposal.params.attachment_hash as string)).toHaveLength(64);
    expect(proposal.rationale).toContain('date set after unlock');
  });

  it('fails closed on held/patient mail without fetching or creating plaintext PDF proposals', async () => {
    const pdfBytes = makeSyntheticPdf(['Lab Report 2026-11-30', 'Sensitive clinical detail']);
    const w = await seedWorld({ name: 'report.pdf', bytes: pdfBytes }, 'Patient report', () => 'patient');

    const fetchSpy = { fetchAttachment: async () => { throw new Error('must not fetch held mail PDF'); } };
    const cards = await proposePdfFiling({
      api: w.api,
      mail: w.mail,
      fetcher: fetchSpy,
      rules: [],
      defaultFolder: 'Finance/Inbox',
      idempotencyKeyPrefix: 'pdf-held-1',
    });
    expect(cards).toEqual([]);
    expect(await w.api.listActionProposals({ include: 'all' })).toHaveLength(0);
  });

  it('falls back to mail date for undated PDFs, rejects unsafe folder paths and empty rules, and enforces byte cap', async () => {
    const { pickPdfFolder } = await import('./rules.js');
    const { parsePdfBytes } = await import('./parse.js');

    for (const bad of [
      '..',
      'Finance/../../etc',
      'Finance/../Secret',
      'Downloads\0',
      'Finance/\uFF24ownloads',
      'Finance/Downloads\u200B',
      'Finance/ Downloads /Sub',
      'C:\\Users\\owner\\Downloads',
    ]) {
      expect(isForbiddenPdfFolder(bad)).toBe(true);
    }

    const picked = pickPdfFolder(
      { sender: 'billing@example.test', subject: 'Invoice', attachmentName: 'bill.pdf' },
      [{ name: 'Empty rule', folder: 'Wrong/Folder', match: {} }],
      'Company/Default',
    );
    expect(picked).toEqual({ folder: 'Company/Default', matchedRule: null });

    await expect(parsePdfBytes(Buffer.alloc(1024), 'big.pdf', { maxBytes: 100 })).rejects.toThrow(/exceeds maximum/);

    // Undated PDF succeeds by falling back to the mail's date.
    const undatedPdf = makeSyntheticPdf(['Annual Membership Receipt', 'No date printed here']);
    const w = await seedWorld({ name: 'receipt.pdf', bytes: undatedPdf }, 'Membership receipt');
    const cards = await proposePdfFiling({
      api: w.api,
      mail: w.mail,
      fetcher: createGmailAttachmentFetcher(w.box),
      rules: [],
      defaultFolder: 'Company/Receipts',
      idempotencyKeyPrefix: 'pdf-undated-1',
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.proposal.params.file_name).toMatch(/^\d{4}-\d{2}-\d{2}_annual-membership-receipt\.pdf$/);
  });

  it('prefers labeled invoice date over due date, handles US dates, and skips clinical PDFs on ordinary mail', async () => {
    const { extractDocumentDate } = await import('./parse.js');
    expect(extractDocumentDate('Due Date: 2026-12-15\nInvoice Date: 30 November 2026')).toBe('2026-11-30');
    expect(extractDocumentDate('Statement 12/31/2026')).toBe('2026-12-31');

    // Ordinary mail carrying a clinical PDF must NOT produce a plaintext proposal.
    const clinicalPdf = makeSyntheticPdf(['Discharge Summary', 'Patient Name: Sample Patient', 'Diagnosis: Fever']);
    const w = await seedWorld({ name: 'attachment.pdf', bytes: clinicalPdf }, 'Forwarded file');
    const cards = await proposePdfFiling({
      api: w.api,
      mail: w.mail,
      fetcher: createGmailAttachmentFetcher(w.box),
      rules: [],
      defaultFolder: 'Finance/Inbox',
      idempotencyKeyPrefix: 'pdf-clinical-1',
    });
    expect(cards).toEqual([]);
  });
});
