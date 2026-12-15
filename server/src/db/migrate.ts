import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

/**
 * The folder holding the SQL migrations and drizzle's journal: server/drizzle, found from src/db when
 * run from source, or from dist/server/src/db once built (the build also holds web/src/api, A3).
 */
export const MIGRATIONS_FOLDER = [
  fileURLToPath(new URL('../../drizzle', import.meta.url)),
  fileURLToPath(new URL('../../../../drizzle', import.meta.url)),
].find((dir) => existsSync(join(dir, 'meta', '_journal.json')))
  ?? fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Runs every pending migration. Connect as nambox_migrate, never as the app. */
export async function runMigrations(migrator: Sql): Promise<void> {
  await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS_FOLDER });
}
