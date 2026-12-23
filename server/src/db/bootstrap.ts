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

function coreMailFacet(
  key: string,
  label: string,
  type: FacetType,
  cardinality: 'one' | 'many' = 'one',
): FacetDef {
  return {
    key,
    label,
    type,
    cardinality,
    required: false,
    sensitivity: 'normal',
    applies_to: ['mail'],
    origin: 'core',
    retired_at: null,
    ...(type === 'multi_select' || type === 'select' ? { options: [] } : {}),
  };
}

/**
 * Initial canonical registry seeded during bootstrap, including core + GB8 V2-18..V2-22 mail facets.
 */
export const DEFAULT_BOOTSTRAP_REGISTRY: Registry = {
  kinds: [{ key: 'mail', label: 'Mail' }],
  facets: [
    coreMailFacet('workspace_tags', 'Workspaces', 'multi_select', 'many'),
    coreMailFacet('workspaces', 'Canonical Workspaces', 'text', 'many'),
    coreMailFacet('tags', 'Tags', 'text', 'many'),
    coreMailFacet('record_kind', 'Record Kind', 'text'),
    coreMailFacet('source_channel', 'Source Channel', 'text'),
    coreMailFacet('source_date', 'Source Date', 'date'),
    coreMailFacet('retention_mode', 'Retention Mode', 'text'),
    coreMailFacet('retention_choice', 'Retention Choice', 'text'),
    coreMailFacet('kept_summary', 'Kept Summary', 'text'),
    coreMailFacet('waiting_on', 'Waiting On', 'text'),
    coreMailFacet('due_at', 'Due At', 'datetime'),
    coreMailFacet('completed_at', 'Completed At', 'datetime'),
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
    coreMailFacet('reference_no', 'Reference Number', 'text'),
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
  ],
  packs: [],
};

/**
 * Idempotently merges any missing default kinds/facets from DEFAULT_BOOTSTRAP_REGISTRY into an
 * existing tenant registry. Strictly additive: never overwrites existing facets or owner-customized options.
 */
export function mergeDefaultRegistryFacets(existing: Registry): { registry: Registry; changed: boolean } {
  const next: Registry = {
    kinds: [...(existing.kinds ?? [])],
    facets: [...(existing.facets ?? [])],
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

  const existingFacets = new Set(next.facets.map((f) => f.key));
  for (const facet of DEFAULT_BOOTSTRAP_REGISTRY.facets) {
    if (!existingFacets.has(facet.key)) {
      next.facets.push(facet);
      existingFacets.add(facet.key);
      changed = true;
    }
  }

  return { registry: next, changed };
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
