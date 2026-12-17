// The login reads the app password from A6's sealed store, for its own tenant only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { Keyring, SecretStore } from '../../secrets/index.js';
import { APP_PASSWORD_SECRET, gmailLogin, MailLoginMissing } from './login.js';

const TENANT_A = '0190e000-0000-7000-8000-00000000b1a1';
const TENANT_B = '0190e000-0000-7000-8000-00000000b1b1';
const OWNER = { id: '0190c000-0000-7000-8000-0000000000b1', kind: 'owner' as const };
const FAKE = 'wxyz wxyz wxyz wxyz'; // made up

let db: TestDatabase;
let store: SecretStore;

beforeAll(async () => {
  db = await startTestDatabase();
  for (const [id, name] of [[TENANT_A, 'Login tenant A'], [TENANT_B, 'Login tenant B']] as const) {
    await createTenant(db.as('nambox_migrate'), id, name);
  }
  store = new SecretStore(db.as('nambox_app'), new Keyring([{ version: 1, key: randomBytes(32) }]));
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('Gmail login from the sealed store (B1 with A6)', () => {
  it('uses the saved app password', async () => {
    await store.put(TENANT_A, APP_PASSWORD_SECRET, FAKE, OWNER);
    const options = await gmailLogin(store, TENANT_A, 'owner@example.test').imapOptions();
    expect(options.auth).toEqual({ user: 'owner@example.test', pass: 'wxyzwxyzwxyzwxyz' });
  });

  it("never reads another tenant's password", async () => {
    await expect(gmailLogin(store, TENANT_B, 'other@example.test').imapOptions()).rejects.toBeInstanceOf(MailLoginMissing);
  });
});
