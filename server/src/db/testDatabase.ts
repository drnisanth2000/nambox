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

/** Roles are cluster-wide, so fixtures that share one external server take turns. */
const FIXTURE_LOCK = 'nambox_test_fixture';

export async function startTestDatabase(): Promise<TestDatabase> {
  // Each step registers its undo; on a failed setup or at stop() every undo runs, newest first,
  // and one failure does not skip the rest.
  const undo: (() => Promise<unknown>)[] = [];
  const cleanup = async () => {
    const errors: unknown[] = [];
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    undo.length = 0;
    if (errors.length) throw new AggregateError(errors, 'test database cleanup failed');
  };

  try {
    let container: StartedTestContainer | undefined;
    let adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
    if (!adminUrl) {
      container = await new GenericContainer('postgres:17-alpine')
        .withEnvironment({ POSTGRES_PASSWORD: 'test-admin' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start();
      const started = container;
      undo.push(() => started.stop());
      adminUrl = `postgres://postgres:test-admin@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
    }
    const admin = postgres(adminUrl, { max: 2, onnotice: () => {} });
    undo.push(() => admin.end());
    if (!container) {
      // Held on its own connection for the whole fixture, teardown included. Advisory locks
      // belong to one database, so every fixture takes it in the same one: postgres.
      const lockUrl = new URL(adminUrl);
      lockUrl.pathname = '/postgres';
      const lockSql = postgres(lockUrl.toString(), { max: 1, onnotice: () => {} });
      undo.push(() => lockSql.end());
      const lock = await lockSql.reserve();
      undo.push(async () => lock.release());
      await lock`SELECT pg_advisory_lock(hashtext(${FIXTURE_LOCK}))`;
      undo.push(() => lock`SELECT pg_advisory_unlock(hashtext(${FIXTURE_LOCK}))`);
    }
    const base = new URL(adminUrl);
    const passwords = Object.fromEntries(ROLES.map((r) => [r, `test-${r}`])) as Record<RoleName, string>;
    const suffix = container ? '' : `_${process.pid}`;
    const database = `${DATABASE}${suffix}`;
    if (!container) {
      // Left over from a run that could not clean up: the database first, or its roles stay referenced.
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      for (const role of ROLES) await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      for (const role of ROLES) undo.push(() => admin.unsafe(`DROP ROLE IF EXISTS ${role}`));
      undo.push(() => admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`));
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
        const created = postgres(url.toString(), { max: 4, onnotice: () => {} });
        pools.set(role, created);
        undo.push(() => created.end()); // each pool its own step, so one failure skips no other
        pool = created;
      }
      return pool;
    };
    await runMigrations(as('nambox_migrate'));

    return { as, stop: cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}
