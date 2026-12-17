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

const IDENT = /^[a-z_][a-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
      // Ensure the tenant has an initial registry with the workspace_tags facet (preserving any existing registry).
      const defaultRegistry = {
        kinds: [],
        facets: [
          {
            key: 'workspace_tags',
            label: 'Workspaces',
            type: 'multi_select',
            cardinality: 'many',
            required: false,
            sensitivity: 'normal',
            applies_to: ['mail'],
            origin: 'core',
            retired_at: null,
            options: [],
          },
        ],
        packs: [],
      };
      await withTenant(migrator, tenantId, (tx) => tx`
        INSERT INTO registries (tenant_id, registry)
        VALUES (${tenantId}, ${JSON.stringify(defaultRegistry)}::text::jsonb)
        ON CONFLICT (tenant_id) DO NOTHING
      `);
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
