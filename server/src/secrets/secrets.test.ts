// A6 acceptance: a stored secret is not its plain value, a wrong key fails to open it, nothing a
// secret holds reaches the logs, and one tenant cannot read or borrow another's. Made-up values only.
import { randomBytes } from 'node:crypto';
import { format } from 'node:util';
import type { Sql } from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { Keyring, keyringFromEnv, SecretStore, SecretUnreadable } from './index.js';

const TENANT_A = '0190a000-0000-7000-8000-0000000000a6';
const TENANT_B = '0190b000-0000-7000-8000-0000000000b6';
const TENANT_C = '0190d000-0000-7000-8000-0000000000d6';
const OWNER = { id: '0190c000-0000-7000-8000-0000000000c6', kind: 'owner' as const };
const FAKE_PASSWORD = 'fake-app-password-for-tests-only';

const keyOne = { version: 1, key: randomBytes(32) };
const keyTwo = { version: 2, key: randomBytes(32) };

let db: TestDatabase;
let app: Sql;
let owner: Sql;

/** Everything written to the console or to stdout/stderr while `run` goes. */
async function captureLogs(run: () => Promise<unknown>): Promise<string> {
  const out: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(format(...a))));
  const write = (chunk: unknown) => (out.push(String(chunk)), true);
  const so = vi.spyOn(process.stdout, 'write').mockImplementation(write as never);
  const se = vi.spyOn(process.stderr, 'write').mockImplementation(write as never);
  try {
    await run().catch((e: unknown) => out.push(format(e), JSON.stringify(e)));
  } finally {
    for (const s of [...spies, so, se]) s.mockRestore();
  }
  return out.join('\n');
}

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
  owner = db.as('nambox_migrate');
  await createTenant(owner, TENANT_A, 'Sample tenant A');
  await createTenant(owner, TENANT_B, 'Sample tenant B');
  await createTenant(owner, TENANT_C, 'Sample tenant C');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

afterEach(() => vi.restoreAllMocks());

describe('secrets (A6)', () => {
  it('stores a sealed value, not the plain one, and reads it back', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await store.put(TENANT_A, 'gmail_app_password', FAKE_PASSWORD, OWNER);

    const [row] = await withTenant(owner, TENANT_A, (tx) => tx<{ ciphertext: Buffer; nonce: Buffer }[]>`
      SELECT ciphertext, nonce FROM secrets WHERE name = 'gmail_app_password'`);
    expect(row!.ciphertext.toString('utf8')).not.toContain(FAKE_PASSWORD);
    expect(row!.ciphertext.includes(Buffer.from(FAKE_PASSWORD))).toBe(false);
    expect(await store.get(TENANT_A, 'gmail_app_password')).toBe(FAKE_PASSWORD);
  });

  it('gives a fresh nonce each time, so saving the same value twice stores different bytes', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    const read = async () => (await withTenant(owner, TENANT_A, (tx) => tx<{ ciphertext: Buffer; nonce: Buffer }[]>`
      SELECT ciphertext, nonce FROM secrets WHERE name = 'ai_key'`))[0]!;
    await store.put(TENANT_A, 'ai_key', 'fake-ai-key', OWNER);
    const first = await read();
    await store.put(TENANT_A, 'ai_key', 'fake-ai-key', OWNER);
    const second = await read();
    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it('a wrong key fails to open the secret, and says only its name', async () => {
    await new SecretStore(app, new Keyring([keyOne])).put(TENANT_A, 'wrong_key_case', FAKE_PASSWORD, OWNER);
    const wrong = new SecretStore(app, new Keyring([{ version: 1, key: randomBytes(32) }]));
    const err = await wrong.get(TENANT_A, 'wrong_key_case').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretUnreadable);
    expect(String((err as Error).message)).toBe('The secret "wrong_key_case" could not be opened');
  });

  it('a retired key fails to open the secret', async () => {
    await new SecretStore(app, new Keyring([keyOne])).put(TENANT_A, 'retired_case', FAKE_PASSWORD, OWNER);
    const onlyNew = new SecretStore(app, new Keyring([keyTwo]));
    await expect(onlyNew.get(TENANT_A, 'retired_case')).rejects.toBeInstanceOf(SecretUnreadable);
  });

  it('a tampered row fails to open', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await store.put(TENANT_A, 'tamper_case', FAKE_PASSWORD, OWNER);
    await withTenant(owner, TENANT_A, (tx) => tx`
      UPDATE secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 1)
       WHERE name = 'tamper_case'`);
    await expect(store.get(TENANT_A, 'tamper_case')).rejects.toBeInstanceOf(SecretUnreadable);
  });

  it('a sealed value copied to another name or tenant fails to open', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await store.put(TENANT_A, 'copy_source', FAKE_PASSWORD, OWNER);
    await store.put(TENANT_A, 'copy_target', 'other-made-up-value', OWNER);
    await store.put(TENANT_B, 'copy_source', 'tenant-b-made-up-value', OWNER);
    const [src] = await withTenant(owner, TENANT_A, (tx) => tx<{ nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer }[]>`
      SELECT nonce, ciphertext, auth_tag FROM secrets WHERE name = 'copy_source'`);
    await withTenant(owner, TENANT_A, (tx) => tx`
      UPDATE secrets SET nonce = ${src!.nonce}, ciphertext = ${src!.ciphertext}, auth_tag = ${src!.auth_tag}
       WHERE name = 'copy_target'`);
    await withTenant(owner, TENANT_B, (tx) => tx`
      UPDATE secrets SET nonce = ${src!.nonce}, ciphertext = ${src!.ciphertext}, auth_tag = ${src!.auth_tag}
       WHERE name = 'copy_source'`);
    await expect(store.get(TENANT_A, 'copy_target')).rejects.toBeInstanceOf(SecretUnreadable);
    await expect(store.get(TENANT_B, 'copy_source')).rejects.toBeInstanceOf(SecretUnreadable);
  });

  it('one tenant cannot see another tenant\'s secrets', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await store.put(TENANT_A, 'only_a', FAKE_PASSWORD, OWNER);
    expect(await store.get(TENANT_B, 'only_a')).toBeNull();
    const rows = await withTenant(app, TENANT_B, (tx) => tx`SELECT name FROM secrets WHERE name = 'only_a'`);
    expect(rows).toHaveLength(0);
  });

  it('no secret value or key reaches the logs, the audit log, or an error', async () => {
    const keyring = new Keyring([keyOne]);
    const store = new SecretStore(app, keyring);
    const logs = await captureLogs(async () => {
      await store.put(TENANT_A, 'log_case', FAKE_PASSWORD, OWNER);
      await store.get(TENANT_A, 'log_case');
      console.log('keyring', keyring, JSON.stringify({ keyring }));
      await new SecretStore(app, new Keyring([{ version: 1, key: randomBytes(32) }])).get(TENANT_A, 'log_case');
      await store.put(TENANT_A, 'Not A Name', FAKE_PASSWORD, OWNER);
    });
    expect(logs).toContain('could not be opened');
    expect(logs).not.toContain(FAKE_PASSWORD);
    expect(logs).not.toContain(keyOne.key.toString('base64'));
    expect(logs).not.toContain(keyOne.key.toString('hex'));

    const audit = await withTenant(owner, TENANT_A, (tx) => tx<{ action: string; detail: unknown }[]>`
      SELECT action, detail FROM audit_events WHERE detail->>'name' = 'log_case'`);
    expect(audit.map((a) => a.action)).toEqual(['secret.save']);
    expect(JSON.stringify(audit)).not.toContain(FAKE_PASSWORD);
  });

  it('records save, replace and remove in the audit log', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await store.put(TENANT_A, 'audit_case', 'made-up-1', OWNER);
    await store.put(TENANT_A, 'audit_case', 'made-up-2', OWNER);
    expect(await store.remove(TENANT_A, 'audit_case', OWNER)).toBe(true);
    expect(await store.remove(TENANT_A, 'audit_case', OWNER)).toBe(false);
    expect(await store.get(TENANT_A, 'audit_case')).toBeNull();
    const audit = await withTenant(owner, TENANT_A, (tx) => tx<{ action: string }[]>`
      SELECT action FROM audit_events WHERE detail->>'name' = 'audit_case' ORDER BY seq`);
    expect(audit.map((a) => a.action)).toEqual(['secret.save', 'secret.replace', 'secret.remove']);
  });

  it('re-seals old rows with a new key, after which the old key can be retired', async () => {
    await new SecretStore(app, new Keyring([keyOne])).put(TENANT_C, 'rotate_case', FAKE_PASSWORD, OWNER);
    const both = new SecretStore(app, new Keyring([keyOne, keyTwo]));
    expect(await both.get(TENANT_C, 'rotate_case')).toBe(FAKE_PASSWORD);
    expect(await both.reseal(TENANT_C)).toBe(1);
    expect(await both.reseal(TENANT_C)).toBe(0);
    expect(await new SecretStore(app, new Keyring([keyTwo])).get(TENANT_C, 'rotate_case')).toBe(FAKE_PASSWORD);
  });
});

describe('secrets edge cases (A6)', () => {
  it('two saves of a new name at once log one save and one replace', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await Promise.all([
      store.put(TENANT_C, 'race_case', 'made-up-a', OWNER),
      store.put(TENANT_C, 'race_case', 'made-up-b', OWNER),
    ]);
    const audit = await withTenant(owner, TENANT_C, (tx) => tx<{ action: string }[]>`
      SELECT action FROM audit_events WHERE detail->>'name' = 'race_case' ORDER BY seq`);
    expect(audit.map((a) => a.action)).toEqual(['secret.save', 'secret.replace']);
  });

  it('refuses an empty secret, naming only the secret', async () => {
    const store = new SecretStore(app, new Keyring([keyOne]));
    await expect(store.put(TENANT_C, 'empty_case', '', OWNER)).rejects.toThrow('the secret "empty_case" is empty');
    expect(await store.get(TENANT_C, 'empty_case')).toBeNull();
  });

  it('a changed key version fails to open, even when both keys are known', async () => {
    const both = new SecretStore(app, new Keyring([keyOne, keyTwo]));
    await new SecretStore(app, new Keyring([keyOne])).put(TENANT_C, 'version_case', FAKE_PASSWORD, OWNER);
    await withTenant(owner, TENANT_C, (tx) => tx`UPDATE secrets SET key_version = 2 WHERE name = 'version_case'`);
    await expect(both.get(TENANT_C, 'version_case')).rejects.toBeInstanceOf(SecretUnreadable);
  });

  it('reseal leaves rows sealed by a newer key alone', async () => {
    const tenant = '0190e000-0000-7000-8000-0000000000e6';
    await createTenant(owner, tenant, 'Sample tenant E');
    await new SecretStore(app, new Keyring([keyOne, keyTwo])).put(tenant, 'newer_case', FAKE_PASSWORD, OWNER);
    expect(await new SecretStore(app, new Keyring([keyOne])).reseal(tenant)).toBe(0);
    expect(await new SecretStore(app, new Keyring([keyTwo])).get(tenant, 'newer_case')).toBe(FAKE_PASSWORD);
  });
});

describe('keyring (A6)', () => {
  it('reads keys from the environment and seals with the newest', () => {
    const ring = keyringFromEnv({
      NAMBOX_SECRET_KEYS: `1:${keyOne.key.toString('base64')}, 2:${keyTwo.key.toString('base64')}`,
    });
    expect(ring.currentVersion).toBe(2);
    expect(ring.key(1)!.equals(keyOne.key)).toBe(true);
  });

  it('refuses a missing, short or repeated key, without echoing it', () => {
    expect(() => keyringFromEnv({})).toThrow('NAMBOX_SECRET_KEYS is not set');
    const short = randomBytes(16).toString('base64');
    expect(() => keyringFromEnv({ NAMBOX_SECRET_KEYS: `1:${short}` })).toThrow(/must be 32 bytes/);
    try {
      keyringFromEnv({ NAMBOX_SECRET_KEYS: `1:${short}` });
    } catch (e) {
      expect(String(e)).not.toContain(short);
    }
    expect(() => new Keyring([keyOne, { ...keyOne }])).toThrow(/listed twice/);
    expect(() => new Keyring([{ version: 2_147_483_648, key: keyOne.key }])).toThrow(/from 1 to 2147483647/);
    const ring = new Keyring([keyOne]);
    ring.key(1)!.fill(0);
    expect(ring.key(1)!.equals(keyOne.key)).toBe(true);
    expect(() => keyringFromEnv({ NAMBOX_SECRET_KEYS: 'not-a-key' })).toThrow(/entry 1 is not version:base64/);
  });
});
