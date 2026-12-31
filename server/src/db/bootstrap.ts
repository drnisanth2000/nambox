// One-shot database role setup & Drizzle migration CLI for production (pre-F4 wiring).
// Safe to run against Docker Compose's already-initialized `nambox` database: creates or updates
// the four §11.5 roles (`nambox_migrate`, `nambox_app`, `nambox_verify`, `nambox_purge`) with
// NOBYPASSRLS, grants database ownership/connect privileges, runs pending SQL migrations as
// `nambox_migrate`, and optionally ensures the single owner tenant exists.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres, { type Sql } from 'postgres';
import { runMigrations } from './migrate.js';
import { ROLES, type RolePasswords } from './roles.js';
import { createTenant, withTenant } from './tenant.js';

import type { FacetDef, FacetType, Registry } from '../../../web/src/api/contract.js';

const IDENT = /^[a-z_][a-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function coreFacet(
  key: string,
  label: string,
  type: FacetType,
  appliesTo: string[],
  cardinality: 'one' | 'many' = 'one',
): FacetDef {
  return {
    key,
    label,
    type,
    cardinality,
    required: false,
    sensitivity: 'normal',
    applies_to: appliesTo,
    origin: 'core',
    retired_at: null,
    ...(type === 'multi_select' || type === 'select' ? { options: [] } : {}),
  };
}

function coreMailFacet(
  key: string,
  label: string,
  type: FacetType,
  cardinality: 'one' | 'many' = 'one',
): FacetDef {
  return coreFacet(key, label, type, ['mail'], cardinality);
}

/**
 * Initial canonical registry seeded during bootstrap, including core + GB8 mail facets
 * and GB10 Quick Capture (`note`) & Zoho 4-Stage Deal (`deal`) kinds/facets.
 */
export const DEFAULT_BOOTSTRAP_REGISTRY: Registry = {
  kinds: [
    { key: 'mail', label: 'Mail' },
    { key: 'note', label: 'Note' },
    { key: 'deal', label: 'Deal' },
    { key: 'calendar_event', label: 'Calendar Event' },
    { key: 'person_context_card', label: 'Person Context Card' },
    { key: 'topic_context_card', label: 'Topic Context Card' },
    { key: 'department_context_card', label: 'Department Context Card' },
    { key: 'story', label: 'Story' },
    { key: 'parser_template', label: 'Parser Template' },
    { key: 'snippet', label: 'Snippet' },
    { key: 'mcp_client', label: 'MCP Client' },
    { key: 'vault_item', label: 'Vault Item' },
  ],
  facets: [
    coreFacet('workspace_tags', 'Workspaces', 'multi_select', ['mail', 'note', 'deal'], 'many'),
    coreFacet('workspaces', 'Canonical Workspaces', 'text', ['mail', 'note', 'deal', 'snippet'], 'many'),
    coreFacet('tags', 'Tags', 'text', ['mail', 'note', 'deal', 'snippet'], 'many'),
    coreFacet('title', 'Title', 'text', ['mail', 'note', 'deal', 'calendar_event', 'story', 'snippet']),
    coreFacet('record_kind', 'Record Kind', 'text', ['mail', 'note', 'deal']),
    coreFacet('source_channel', 'Source Channel', 'text', ['mail', 'note', 'deal']),
    coreFacet('occurred_at', 'Occurred At', 'datetime', ['mail', 'note', 'deal']),
    coreFacet('source_date', 'Source Date', 'date', ['mail', 'note', 'deal']),
    coreFacet('retention_mode', 'Retention Mode', 'text', ['mail', 'note', 'deal']),
    coreMailFacet('retention_choice', 'Retention Choice', 'text'),
    coreMailFacet('kept_summary', 'Kept Summary', 'text'),
    coreFacet('waiting_on', 'Waiting On', 'text', ['mail', 'note', 'deal']),
    coreFacet('due_at', 'Due At', 'datetime', ['mail', 'note', 'deal']),
    coreFacet('completed_at', 'Completed At', 'datetime', ['mail', 'note', 'deal']),
    // Triage, snooze, labels & drafts (`mail`, `note`, `deal`, Round-3 C5/D11)
    coreFacet('inbox_state', 'Inbox State', 'text', ['mail', 'note']),
    coreMailFacet('snoozed_until', 'Snoozed Until', 'datetime'),
    coreMailFacet('snooze_note', 'Snooze Note', 'text'),
    coreFacet('nb_labels', 'NamBox Labels', 'text', ['mail', 'note', 'deal'], 'many'),
    coreFacet('priority', 'Priority', 'text', ['mail', 'note']),
    coreMailFacet('draft_reply', 'Draft Reply', 'text'),
    coreMailFacet('email_labels', 'Email Labels', 'text', 'many'),
    // Quick Capture (`note`, V2-37)
    coreFacet('url', 'Link', 'url', ['note']),
    coreFacet('media_types', 'Media Types', 'text', ['mail', 'note', 'deal'], 'many'),
    coreFacet('capture_token_id', 'Capture Token ID', 'text', ['note']),
    // Calendar Events (`calendar_event`, Round-3 C5/D11)
    coreFacet('event_start_at', 'Event Start', 'datetime', ['calendar_event']),
    coreFacet('event_end_at', 'Event End', 'datetime', ['calendar_event']),
    coreFacet('event_location', 'Event Location', 'text', ['calendar_event']),
    coreFacet('event_notes', 'Event Notes', 'text', ['calendar_event']),
    coreFacet('source_mail_id', 'Source Mail ID', 'text', ['calendar_event']),
    // Stories (`story`, Round-3 C5/D11)
    coreFacet('story_status', 'Story Status', 'text', ['story']),
    coreFacet('story_summary', 'Story Summary', 'text', ['story']),
    coreFacet('vendor', 'Vendor', 'text', ['story']),
    coreFacet('filing_folder', 'Filing Folder', 'text', ['story']),
    // Multi-Line Snippets (`snippet`, V2-28a)
    coreFacet('workspace', 'Workspace', 'text', ['snippet']),
    coreFacet('lines', 'Lines', 'text', ['snippet'], 'many'),
    coreFacet('order_index', 'Order Index', 'number', ['snippet']),
    coreFacet('sensitivity', 'Sensitivity', 'text', ['snippet']),
    coreFacet('media_ref', 'Media Reference', 'text', ['snippet']),
    // Zoho 4-Stage Reseller Deals (`deal`, V2-27)
    coreFacet('customer_name', 'Customer Name', 'text', ['deal']),
    coreFacet('deal_stage', 'Deal Stage', 'text', ['deal']),
    coreFacet('currency', 'Currency', 'text', ['deal']),
    coreFacet('sale_amount_paise', 'Sale Amount (Paise)', 'number', ['deal']),
    coreFacet('vendor_cost_paise', 'Vendor Cost (Paise)', 'number', ['deal']),
    coreFacet('gst_fees_paise', 'GST & Fees (Paise)', 'number', ['deal']),
    coreFacet('net_margin_paise', 'Net Margin (Paise)', 'number', ['deal']),
    coreFacet('margin_percent_bps', 'Margin (bps)', 'number', ['deal']),
    coreFacet('invoice_number', 'Invoice Number', 'text', ['deal']),
    coreFacet('po_number', 'PO Number', 'text', ['deal']),
    coreFacet('phone_context_note', 'Phone Context Note', 'text', ['deal']),
    coreFacet('needs_phone_context', 'Needs Phone Context', 'bool', ['deal']),
    coreFacet('phone_context_prompt', 'Phone Context Prompt', 'text', ['deal']),
    coreFacet('zoho_filing_proposal_id', 'Zoho Filing Proposal ID', 'text', ['deal']),
    coreFacet('zoho_filing_state', 'Zoho Filing State', 'text', ['deal']),
    // Personal UPI (V2-21)
    coreMailFacet('upi_merchant', 'UPI Merchant', 'text'),
    coreMailFacet('upi_amount_inr', 'UPI Amount (INR)', 'number'),
    coreMailFacet('upi_direction', 'UPI Direction', 'text'),
    coreMailFacet('upi_vpa', 'UPI VPA', 'text'),
    coreMailFacet('upi_utr', 'UPI UTR', 'text'),
    coreMailFacet('upi_category', 'UPI Category', 'text'),
    coreMailFacet('upi_note', 'UPI Note', 'text'),
    coreMailFacet('upi_display_label', 'UPI Display Label', 'text'),
    // Bank Statement & Company NetBanking (V2-21)
    coreMailFacet('bank_name', 'Bank Name', 'text'),
    coreMailFacet('account_last4', 'Account Last 4', 'text'),
    coreMailFacet('statement_period', 'Statement Period', 'text'),
    coreMailFacet('opening_balance_inr', 'Opening Balance (INR)', 'number'),
    coreMailFacet('closing_balance_inr', 'Closing Balance (INR)', 'number'),
    coreMailFacet('has_pdf_attachment', 'Has PDF Attachment', 'bool'),
    coreMailFacet('netbanking_rail', 'NetBanking Rail', 'text'),
    coreMailFacet('netbanking_direction', 'NetBanking Direction', 'text'),
    coreMailFacet('netbanking_amount_inr', 'NetBanking Amount (INR)', 'number'),
    coreMailFacet('counterparty', 'Counterparty', 'text'),
    coreFacet('reference_no', 'Reference Number', 'text', ['mail', 'story']),
    // Subscriptions (V2-21)
    coreMailFacet('subscription_service', 'Subscription Service', 'text'),
    coreMailFacet('subscription_status', 'Subscription Status', 'text'),
    coreMailFacet('subscription_amount', 'Subscription Amount', 'number'),
    coreMailFacet('subscription_currency', 'Subscription Currency', 'text'),
    coreMailFacet('subscription_cadence', 'Subscription Cadence', 'text'),
    coreMailFacet('next_renewal_date', 'Next Renewal Date', 'date'),
    coreMailFacet('manage_link', 'Manage Link', 'url'),
    // OTP & Security Alerts (V2-22)
    coreMailFacet('security_alert_category', 'Security Alert Category', 'text'),
    coreMailFacet('security_alert_label', 'Security Alert Label', 'text'),
    coreMailFacet('security_severity', 'Security Severity', 'text'),
    coreMailFacet('security_badge', 'Security Badge', 'text'),
    coreMailFacet('batchable_with_otp', 'Batchable With OTP', 'bool'),
    coreMailFacet('otp_digits_length', 'OTP Digits Length', 'number'),
    coreMailFacet('otp_expires_minutes', 'OTP Expires Minutes', 'number'),
    coreMailFacet('issuer', 'Issuer', 'text'),
    // Action-Link Open Loops (V2-19)
    coreMailFacet('loop_status', 'Open Loop Status', 'text'),
    coreMailFacet('action_link_url', 'Action Link URL', 'url'),
    coreMailFacet('action_link_domain', 'Action Link Domain', 'text'),
    coreMailFacet('action_link_verified', 'Action Link Verified', 'bool'),
    coreMailFacet('expected_merchant', 'Expected Merchant', 'text'),
    coreMailFacet('expected_amount_inr', 'Expected Amount (INR)', 'number'),
    coreMailFacet('reference_id', 'Reference ID', 'text'),
    coreMailFacet('closed_by_receipt_id', 'Closed By Receipt ID', 'text'),
    // R23/R24 3-engine proposals & redacted AI transparency payloads (JSON-serialized text)
    coreMailFacet('ai_suggestion', 'AI Suggestion', 'text'),
    coreMailFacet('decision_suggestion', 'Decision Suggestion', 'text'),
    coreMailFacet('ml_suggestion', 'ML Suggestion', 'text'),
    coreMailFacet('rule_suggestion', 'Rule Suggestion', 'text'),
    // R3-13 / R3-15 Authentication-Results, List-Unsubscribe, List-Id & Gmail Thread ID
    coreMailFacet('auth_spf', 'SPF Result', 'text'),
    coreMailFacet('auth_dkim', 'DKIM Result', 'text'),
    coreMailFacet('auth_dmarc', 'DMARC Result', 'text'),
    coreMailFacet('list_unsubscribe_url', 'List-Unsubscribe URL', 'url'),
    coreMailFacet('list_unsubscribe_mailto', 'List-Unsubscribe Mailto', 'text'),
    coreMailFacet('list_unsubscribe_one_click', 'List-Unsubscribe One-Click', 'bool'),
    coreMailFacet('list_id', 'List ID', 'text'),
    coreMailFacet('thread_id', 'Thread ID', 'text'),
  ],
  packs: [],
};

/**
 * Idempotently merges any missing default kinds/facets (and new applies_to kinds on existing facets)
 * from DEFAULT_BOOTSTRAP_REGISTRY into an existing tenant registry. Strictly additive: never
 * overwrites existing facet types or owner-customized options.
 */
export function mergeDefaultRegistryFacets(existing: Registry): { registry: Registry; changed: boolean } {
  const next: Registry = {
    kinds: [...(existing.kinds ?? [])],
    facets: (existing.facets ?? []).map((f) => ({ ...f, applies_to: [...(f.applies_to ?? [])] })),
    packs: [...(existing.packs ?? [])],
  };
  let changed = false;

  const existingKinds = new Set(next.kinds.map((k) => k.key));
  for (const kind of DEFAULT_BOOTSTRAP_REGISTRY.kinds) {
    if (!existingKinds.has(kind.key)) {
      next.kinds.push(kind);
      existingKinds.add(kind.key);
      changed = true;
    }
  }

  const facetByKey = new Map(next.facets.map((f) => [f.key, f]));
  for (const facet of DEFAULT_BOOTSTRAP_REGISTRY.facets) {
    const current = facetByKey.get(facet.key);
    if (!current) {
      const added = { ...facet, applies_to: [...facet.applies_to] };
      next.facets.push(added);
      facetByKey.set(facet.key, added);
      changed = true;
    } else {
      for (const k of facet.applies_to) {
        if (!current.applies_to.includes(k)) {
          current.applies_to.push(k);
          changed = true;
        }
      }
    }
  }

  return { registry: next, changed };
}

/**
 * Idempotently merges any newly added default kinds/facets into an existing tenant's `registries`
 * row under `withTenant` (using the shared per-tenant registry advisory lock). Safe to run as
 * `nambox_app` during server startup (SELECT + UPDATE only; returns `false` if no row exists).
 */
export async function ensureRegistryFacets(sql: Sql, tenantId: string): Promise<boolean> {
  return withTenant(sql, tenantId, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(72491, hashtext(${tenantId}))`;
    const [existingRow] = await tx<{ registry: Registry }[]>`
      SELECT registry FROM registries WHERE tenant_id = ${tenantId} FOR UPDATE
    `;
    if (!existingRow) return false;
    const merged = mergeDefaultRegistryFacets(existingRow.registry);
    if (!merged.changed) return false;
    await tx`
      UPDATE registries
         SET registry = ${JSON.stringify(merged.registry)}::text::jsonb
       WHERE tenant_id = ${tenantId}
    `;
    return true;
  });
}

function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * Idempotently creates or updates the four §11.5 roles and assigns ownership of an existing
 * database (such as Docker Compose's `POSTGRES_DB=nambox`) to `nambox_migrate`.
 */
export async function ensureRolesAndOwnership(
  admin: Sql,
  database: string,
  passwords: RolePasswords,
): Promise<void> {
  if (!IDENT.test(database)) throw new Error('Invalid database name');
  for (const role of ROLES) {
    const password = passwords[role];
    if (!password) throw new Error(`Missing password for role ${role}`);
    const [existing] = await admin<{ rolname: string }[]>`
      SELECT rolname FROM pg_roles WHERE rolname = ${role}
    `;
    if (existing) {
      await admin.unsafe(
        `ALTER ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${quoteLiteral(password)}`,
      );
    } else {
      await admin.unsafe(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${quoteLiteral(password)}`,
      );
    }
  }
  await admin.unsafe(`ALTER DATABASE ${database} OWNER TO nambox_migrate`);
  await admin.unsafe(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await admin.unsafe(
    `GRANT CONNECT ON DATABASE ${database} TO nambox_app, nambox_verify, nambox_purge`,
  );
}

export async function bootstrapDatabase(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const adminUrl = env.POSTGRES_ADMIN_URL;
  if (!adminUrl) throw new Error('POSTGRES_ADMIN_URL is required');
  const database = env.POSTGRES_DB || 'nambox';
  const passwords: RolePasswords = {
    nambox_migrate: env.NAMBOX_MIGRATE_PASSWORD || '',
    nambox_app: env.NAMBOX_APP_PASSWORD || '',
    nambox_verify: env.NAMBOX_VERIFY_PASSWORD || '',
    nambox_purge: env.NAMBOX_PURGE_PASSWORD || '',
  };
  for (const role of ROLES) {
    if (!passwords[role]) {
      throw new Error(`Missing required password env var for ${role}`);
    }
  }

  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    await ensureRolesAndOwnership(admin, database, passwords);
  } finally {
    await admin.end({ timeout: 5 });
  }

  const parsed = new URL(adminUrl);
  parsed.username = 'nambox_migrate';
  parsed.password = passwords.nambox_migrate;
  parsed.pathname = `/${database}`;

  const migrator = postgres(parsed.toString(), {
    username: 'nambox_migrate',
    password: passwords.nambox_migrate,
    database,
    max: 1,
    onnotice: () => {},
  });
  try {
    await runMigrations(migrator);
    const tenantId = env.NAMBOX_TENANT_ID?.trim();
    if (tenantId) {
      if (!UUID.test(tenantId)) throw new Error('NAMBOX_TENANT_ID must be a lowercase UUID');
      const exists = await withTenant(migrator, tenantId, async (tx) => {
        const [row] = await tx<{ id: string }[]>`SELECT id FROM tenants WHERE id = ${tenantId}`;
        return Boolean(row);
      });
      if (!exists) {
        await createTenant(migrator, tenantId, env.NAMBOX_TENANT_NAME?.trim() || 'Owner');
      }
      // Ensure the tenant has an initial registry with core + GB8 canonical mail facets,
      // and idempotently merge any newly added default facets onto existing tenants without overwriting customizations.
      await withTenant(migrator, tenantId, async (tx) => {
        await tx`
          INSERT INTO registries (tenant_id, registry)
          VALUES (${tenantId}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
          ON CONFLICT (tenant_id) DO NOTHING
        `;
        const [existingRow] = await tx<{ registry: Registry }[]>`
          SELECT registry FROM registries WHERE tenant_id = ${tenantId} FOR UPDATE
        `;
        if (existingRow) {
          const merged = mergeDefaultRegistryFacets(existingRow.registry);
          if (merged.changed) {
            await tx`
              UPDATE registries
                 SET registry = ${JSON.stringify(merged.registry)}::text::jsonb
               WHERE tenant_id = ${tenantId}
            `;
          }
        }
      });
    }
  } finally {
    await migrator.end({ timeout: 5 });
  }
}

const isMain = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]!);
if (isMain) {
  bootstrapDatabase().catch((err) => {
    console.error('[nambox] database bootstrap failed:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
