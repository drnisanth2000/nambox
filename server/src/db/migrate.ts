import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

/** The folder holding the SQL migrations and drizzle's journal. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Runs every pending migration. Connect as nambox_migrate, never as the app. */
export async function runMigrations(migrator: Sql): Promise<void> {
  await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS_FOLDER });
}
