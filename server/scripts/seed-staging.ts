// V2-23: Deterministic 1,000-email synthetic staging dataset generator.
// Guarded by NAMBOX_STAGING=true so it refuses to run against any non-staging database.
// 100% invented names and @example.test domains — zero real data, ever.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres, { type Sql } from 'postgres';
import { createRecord, type VersionContent } from '../src/db/records.js';
import { createTenant, withTenant } from '../src/db/tenant.js';

export const DEFAULT_SYNTHETIC_COUNT = 1000;

export interface SyntheticAttachmentMeta {
  [key: string]: string | number | boolean;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

const MIME_PDF = 'application/pdf';
const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function syntheticSha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function buildSyntheticAttachments(index: number, ref: number, workspace: string): SyntheticAttachmentMeta[] {
  // Deterministic ~16.1% subset across all 12 templates and all pages (including index 0).
  if (index % 11 !== 0 && index % 13 !== 0) {
    return [];
  }
  const slug = workspace.toLowerCase();
  const variant = (index * 7 + Math.floor(index / 11)) % 10;
  if (variant <= 4) {
    const name = `${slug}-invoice-ref-${ref}.pdf`;
    return [
      {
        name,
        mime: MIME_PDF,
        size: 48_000 + (index % 19) * 14_320,
        sha256: syntheticSha256(`synth-att:${index}:${name}`),
      },
    ];
  }
  if (variant <= 6) {
    const name = `${slug}-protected-statement-ref-${ref}.pdf`;
    return [
      {
        name,
        mime: MIME_PDF,
        size: 92_000 + (index % 13) * 18_500,
        sha256: syntheticSha256(`synth-att:${index}:${name}`),
        password_protected: true,
      },
    ];
  }
  if (variant === 7) {
    const name = `${slug}-notes-ref-${ref}.docx`;
    return [
      {
        name,
        mime: MIME_DOCX,
        size: 31_400 + (index % 11) * 6_400,
        sha256: syntheticSha256(`synth-att:${index}:${name}`),
      },
    ];
  }
  if (variant === 8) {
    const name = `${slug}-ledger-ref-${ref}.xlsx`;
    return [
      {
        name,
        mime: MIME_XLSX,
        size: 27_800 + (index % 17) * 5_120,
        sha256: syntheticSha256(`synth-att:${index}:${name}`),
      },
    ];
  }
  const pdfName = `${slug}-summary-ref-${ref}.pdf`;
  const xlsxName = `${slug}-breakdown-ref-${ref}.xlsx`;
  return [
    {
      name: pdfName,
      mime: MIME_PDF,
      size: 64_200 + (index % 9) * 9_100,
      sha256: syntheticSha256(`synth-att:${index}:${pdfName}`),
    },
    {
      name: xlsxName,
      mime: MIME_XLSX,
      size: 22_500 + (index % 7) * 4_200,
      sha256: syntheticSha256(`synth-att:${index}:${xlsxName}`),
    },
  ];
}

interface SyntheticTemplate {
  sender: string;
  senderName: string;
  workspace: 'Personal' | 'Company' | 'Clinic';
  recipient: string;
  subjectPrefix: string;
  body: string;
  tags: string[];
  hasPdf: boolean;
}

const TEMPLATES: readonly SyntheticTemplate[] = [
  {
    sender: 'billing@apex-diagnostics.example.test',
    senderName: 'Apex Diagnostics',
    workspace: 'Clinic',
    recipient: 'clinic@example.test',
    subjectPrefix: 'Lab report and GST invoice',
    body: 'Synthetic diagnostic invoice and reference attachment placeholder for staging tests.',
    tags: ['Invoices', 'Clinic'],
    hasPdf: true,
  },
  {
    sender: 'alerts@coastalbank.example.test',
    senderName: 'CoastalBank',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'Monthly statement ready',
    body: 'Your synthetic monthly statement for the test checking account is ready for filing.',
    tags: ['Bank-Statements'],
    hasPdf: true,
  },
  {
    sender: 'upi@snack-corner.example.test',
    senderName: 'Snack Corner',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'UPI debit receipt',
    body: 'Synthetic UPI debit of Rs. 250 at Snack Corner. Add a short note and category.',
    tags: ['UPI'],
    hasPdf: false,
  },
  {
    sender: 'bills@coastal-utility.example.test',
    senderName: 'Coastal Utility',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'Monthly electricity bill',
    body: 'Synthetic electricity bill for testing India FY folder filing and due-date tracking.',
    tags: ['Bills'],
    hasPdf: true,
  },
  {
    sender: 'sales@vendorone.example.test',
    senderName: 'VendorOne',
    workspace: 'Company',
    recipient: 'company@example.test',
    subjectPrefix: 'Reseller purchase invoice',
    body: 'Synthetic vendor licence invoice linked to a 4-stage reseller deal cycle.',
    tags: ['Vendor-Purchases'],
    hasPdf: true,
  },
  {
    sender: 'rakesh.verma@example.test',
    senderName: 'Rakesh Verma',
    workspace: 'Company',
    recipient: 'company@example.test',
    subjectPrefix: 'Renewal payment confirmation',
    body: 'Synthetic customer renewal payment confirmation referencing an open order.',
    tags: ['Deals'],
    hasPdf: false,
  },
  {
    sender: 'statements@apex-pension.example.test',
    senderName: 'Apex Pension',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'Annual contribution reminder',
    body: 'Synthetic repeat reminder notice to exercise history-aware dedup guards.',
    tags: ['Tax'],
    hasPdf: false,
  },
  {
    sender: 'renewals@example-domain.example.test',
    senderName: 'Domain Registrar',
    workspace: 'Company',
    recipient: 'company@example.test',
    subjectPrefix: 'Domain renewal due',
    body: 'Synthetic renewal action link for example-domain.test due in 5 days.',
    tags: ['Open-Loop'],
    hasPdf: false,
  },
  {
    sender: 'arun.kumar@example.test',
    senderName: 'Dr. Arun Kumar',
    workspace: 'Clinic',
    recipient: 'clinic@example.test',
    subjectPrefix: 'CME workshop follow-up',
    body: 'Synthetic peer note from Dr. Arun Kumar regarding upcoming clinical workshop slides.',
    tags: ['CME'],
    hasPdf: false,
  },
  {
    sender: 'tickets@horizonair.example.test',
    senderName: 'HorizonAir',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'Itinerary receipt',
    body: 'Synthetic travel itinerary receipt for filing under FY2026-27/Travel-and-Orders.',
    tags: ['Travel'],
    hasPdf: true,
  },
  {
    sender: 'notice@fundhouse.example.test',
    senderName: 'FundHouse',
    workspace: 'Personal',
    recipient: 'personal@example.test',
    subjectPrefix: 'Quarterly folio summary',
    body: 'Synthetic quarterly mutual fund folio statement.',
    tags: ['Investments'],
    hasPdf: true,
  },
  {
    sender: 'board@medicalboard.example.test',
    senderName: 'MedicalBoard',
    workspace: 'Clinic',
    recipient: 'clinic@example.test',
    subjectPrefix: 'Credential renewal certificate',
    body: 'Synthetic professional credential notice for Permanent folder filing.',
    tags: ['Credentials'],
    hasPdf: true,
  },
];

export interface SyntheticEmailItem {
  index: number;
  content: VersionContent;
}

export function buildSyntheticEmails(count = DEFAULT_SYNTHETIC_COUNT): SyntheticEmailItem[] {
  if (!Number.isInteger(count) || count < 1 || count > 10_000) {
    throw new RangeError('Synthetic email count must be an integer between 1 and 10000');
  }
  const baseMs = Date.parse('2026-12-19T10:00:00Z');
  const items: SyntheticEmailItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const tpl = TEMPLATES[i % TEMPLATES.length]!;
    const ref = 4000 + i;
    const sentAt = new Date(baseMs - i * 36 * 60 * 1000).toISOString();
    const syntheticAttachments = buildSyntheticAttachments(i, ref, tpl.workspace);
    const hasPdf = syntheticAttachments.some((a) => a.mime === MIME_PDF);
    const tagSet = new Set<string>(tpl.tags);
    let recordKind: string | undefined;
    let extraLifeMapFields: Record<string, string | number> = {};
    if (tpl.tags.includes('Invoices') || tpl.tags.includes('Tax') || tpl.tags.includes('Investments')) {
      recordKind = 'invoice';
      tagSet.add('money');
      extraLifeMapFields = {
        amount_inr: 1250 + ((i % 15) * 450),
        merchant: tpl.senderName,
        source_date: sentAt.slice(0, 10),
      };
    } else if (tpl.tags.includes('SaaS')) {
      recordKind = 'subscription';
      tagSet.add('subscription');
      extraLifeMapFields = {
        subscription_service: tpl.senderName,
        amount_inr: 999 + ((i % 4) * 500),
        cadence: 'monthly',
        status: 'Active',
      };
    } else if (tpl.tags.includes('Credentials') || tpl.tags.includes('Suppliers')) {
      recordKind = 'deal';
      tagSet.add('deal');
      extraLifeMapFields = {
        stage: i % 2 === 0 ? 'vendor_purchase' : 'cost_receipt',
      };
    }
    if (i % 7 === 0) {
      extraLifeMapFields = {
        ...extraLifeMapFields,
        waiting_on: tpl.senderName,
        due_at: new Date(baseMs + ((i % 10) + 1) * 24 * 60 * 60 * 1000).toISOString(),
      };
    }
    const content: VersionContent = {
      fields: {
        title: `${tpl.subjectPrefix} — Ref ${ref}`,
        sender: tpl.sender,
        sender_name: tpl.senderName,
        to: [tpl.recipient],
        workspace: tpl.workspace,
        workspaces: [tpl.workspace],
        workspace_tags: [tpl.workspace],
        tags: [...tagSet],
        received_at: sentAt,
        occurred_at: sentAt,
        has_pdf: hasPdf,
        ...(recordKind ? { record_kind: recordKind } : {}),
        ...extraLifeMapFields,
        ...(syntheticAttachments.length > 0 ? { attachments: syntheticAttachments } : {}),
        gmail: {
          gmail_id: `synth-msg-${String(i + 1).padStart(5, '0')}`,
          thread_id: `synth-thr-${String(Math.floor(i / 2) + 1).padStart(5, '0')}`,
          labels: ['INBOX'],
        },
        synthetic: true,
      },
      body: `${tpl.body} [Synthetic item #${i + 1} · Ref ${ref}]`,
      attachments: [],
      trashed: false,
    };
    items.push({ index: i, content });
  }
  return items;
}

export function assertStagingEnv(env: NodeJS.ProcessEnv): void {
  if (env.NAMBOX_STAGING !== 'true') {
    throw new Error('Refusing to seed: NAMBOX_STAGING must be explicitly set to "true"');
  }
  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(databaseUrl);
    } catch {
      throw new Error('Refusing to seed: DATABASE_URL is not a valid URL');
    }
    const queryDb = parsed.searchParams.get('dbname') ?? parsed.searchParams.get('database');
    if (parsed.searchParams.has('service')) {
      throw new Error('Refusing to seed: DATABASE_URL must not use ?service= override');
    }
    const effectiveDb = (queryDb ?? decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))).toLowerCase();
    if (!effectiveDb.includes('staging')) {
      throw new Error('Refusing to seed: DATABASE_URL database name must contain "staging"');
    }
  }
}

export async function seedStagingDataset(
  sql: Sql,
  tenantId: string,
  count = DEFAULT_SYNTHETIC_COUNT,
  opts?: { migrateSql?: Sql },
): Promise<number> {
  if (opts?.migrateSql) {
    await createTenant(opts.migrateSql, tenantId, 'NamBox Staging (Synthetic)');
  }
  // Idempotency guard: do not insert duplicate batches on repeated staging runs.
  const existingCount = await withTenant(sql, tenantId, async (tx) => {
    const [row] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail' AND coalesce((v.fields ->> 'synthetic')::boolean, false) = true`;
    return row?.n ?? 0;
  });
  if (existingCount >= count) {
    return 0;
  }
  const items = buildSyntheticEmails(count).slice(existingCount);
  const owner = { id: tenantId, kind: 'owner' as const };
  // Batch in chunks of 50 so Postgres transactions stay fast and audit sequence stays gapless.
  const chunkSize = 50;
  for (let start = 0; start < items.length; start += chunkSize) {
    const slice = items.slice(start, start + chunkSize);
    await withTenant(sql, tenantId, async (tx) => {
      for (const item of slice) {
        await createRecord(tx, tenantId, {
          kind: 'mail',
          content: item.content,
          actor: owner,
          source: 'import',
          action: 'mail.import',
        });
      }
    });
  }
  return items.length;
}

const isCliEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isCliEntry) {
  assertStagingEnv(process.env);
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const tenantId = process.env.NAMBOX_TENANT_ID?.trim();
  if (!databaseUrl || !tenantId) {
    throw new Error('DATABASE_URL and NAMBOX_TENANT_ID are required for staging seed');
  }
  const count = Number(process.env.NAMBOX_STAGING_SEED_COUNT || String(DEFAULT_SYNTHETIC_COUNT));
  const sql = postgres(databaseUrl, { onnotice: () => {} });
  try {
    const inserted = await seedStagingDataset(sql, tenantId, count);
    if (inserted === 0) {
      console.log(`Staging tenant ${tenantId} already has ${count} synthetic emails; skipping.`);
    } else {
      console.log(`Seeded ${inserted} synthetic emails for staging tenant ${tenantId}.`);
    }
  } finally {
    await sql.end();
  }
}
