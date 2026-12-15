import type { Sql } from 'postgres';

/**
 * The four database roles (§11.5 and decision 235). Roles belong to the whole
 * Postgres cluster, so they are created here, by an administrator, before the
 * first migration runs; never by the running app.
 *
 * - nambox_migrate owns the tables and runs migrations only.
 * - nambox_app serves requests: no RLS bypass, owns nothing.
 * - nambox_verify reads, for the chain verifier and backups.
 * - nambox_purge runs the two named telemetry purges, and nothing else.
 */
export const ROLES = ['nambox_migrate', 'nambox_app', 'nambox_verify', 'nambox_purge'] as const;
export type RoleName = (typeof ROLES)[number];

export type RolePasswords = Record<RoleName, string>;

/** Creates the roles and a database owned by nambox_migrate. Run as an administrator. */
export async function createRolesAndDatabase(
  admin: Sql,
  database: string,
  passwords: RolePasswords,
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(database)) throw new Error('unusual database name refused');
  for (const role of ROLES) {
    const password = passwords[role];
    if (!password) throw new Error(`no password given for ${role}`);
    await admin.unsafe(
      `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${quoteLiteral(password)}`,
    );
  }
  await admin.unsafe(`CREATE DATABASE ${database} OWNER nambox_migrate`);
  await admin.unsafe(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await admin.unsafe(
    `GRANT CONNECT ON DATABASE ${database} TO nambox_app, nambox_verify, nambox_purge`,
  );
}

function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}
