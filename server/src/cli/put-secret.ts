// CLI to store an operator secret (such as gmail_app_password) in NamBox's sealed SecretStore
// by reading the secret value from stdin so it never appears in process argv, tracked files, or logs.
import { createInterface } from 'node:readline';
import postgres from 'postgres';
import { keyringFromEnv, SecretStore } from '../secrets/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_NAME = /^[a-z0-9_.-]{1,64}$/;

async function readStdinSecret(): Promise<string> {
  const chunks: string[] = [];
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    chunks.push(line);
  }
  return chunks.join('\n').trim();
}

async function main(): Promise<void> {
  const name = (process.argv[2] ?? '').trim();
  if (!ALLOWED_NAME.test(name)) {
    throw new Error('Usage: npm --prefix server run secret:put -- <secret_name>  (pipe value via stdin)');
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const tenantId = process.env.NAMBOX_TENANT_ID?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!tenantId || !UUID.test(tenantId)) throw new Error('NAMBOX_TENANT_ID must be a valid UUID');

  const value = await readStdinSecret();
  if (!value) throw new Error('Secret value on stdin must be non-empty');

  const keyring = keyringFromEnv(process.env);
  const sql = postgres(databaseUrl);
  try {
    const store = new SecretStore(sql, keyring);
    await store.put(tenantId, name, value, { id: tenantId, kind: 'owner' });
    console.log(`Saved sealed secret "${name}" for tenant ${tenantId}.`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'Failed to save secret');
  process.exitCode = 1;
});
