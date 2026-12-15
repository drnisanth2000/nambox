import postgres, { type Sql } from 'postgres';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { runMigrations } from './migrate.js';
import { createRolesAndDatabase, ROLES, type RoleName } from './roles.js';

/**
 * A real Postgres for the database tests: Postgres 17 in a container, or the
 * administrator connection in TEST_DATABASE_ADMIN_URL when one is given.
 * Passwords are made up for the test and never leave it.
 */
export interface TestDatabase {
  as(role: RoleName): Sql;
  stop(): Promise<void>;
}

const DATABASE = 'nambox_test';

export async function startTestDatabase(): Promise<TestDatabase> {
  let container: StartedTestContainer | undefined;
  let adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
  if (!adminUrl) {
    container = await new GenericContainer('postgres:17-alpine')
      .withEnvironment({ POSTGRES_PASSWORD: 'test-admin' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    adminUrl = `postgres://postgres:test-admin@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
  }
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const base = new URL(adminUrl);
  const passwords = Object.fromEntries(ROLES.map((r) => [r, `test-${r}`])) as Record<RoleName, string>;
  const suffix = container ? '' : `_${process.pid}`;
  const database = `${DATABASE}${suffix}`;
  if (!container) {
    for (const role of ROLES) await admin.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  }
  await createRolesAndDatabase(admin, database, passwords);

  const pools = new Map<RoleName, Sql>();
  const as = (role: RoleName): Sql => {
    let pool = pools.get(role);
    if (!pool) {
      const url = new URL(base);
      url.username = role;
      url.password = passwords[role];
      url.pathname = `/${database}`;
      pool = postgres(url.toString(), { max: 4, onnotice: () => {} });
      pools.set(role, pool);
    }
    return pool;
  };
  await runMigrations(as('nambox_migrate'));

  return {
    as,
    async stop() {
      for (const pool of pools.values()) await pool.end();
      if (!container) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        for (const role of ROLES) await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      }
      await admin.end();
      await container?.stop();
    },
  };
}
