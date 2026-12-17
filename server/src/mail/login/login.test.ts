import { describe, expect, it } from 'vitest';
import { APP_PASSWORD_SECRET, AppPasswordLogin, MailLoginMissing } from './login.js';

const FAKE = 'abcd efgh ijkl mnop'; // made up, in Google's four-by-four shape

describe('mail login (B1)', () => {
  it('signs in to Gmail with the saved app password, spaces removed', async () => {
    const asked: string[] = [];
    const login = new AppPasswordLogin('owner@example.test', async (name) => { asked.push(name); return FAKE; });

    expect(await login.imapOptions()).toEqual({
      host: 'imap.gmail.com', port: 993, secure: true, auth: { user: 'owner@example.test', pass: 'abcdefghijklmnop' },
    });
    expect(asked).toEqual([APP_PASSWORD_SECRET]);
  });

  it('says plainly when no password is saved', async () => {
    const login = new AppPasswordLogin('owner@example.test', async () => null);
    await expect(login.imapOptions()).rejects.toBeInstanceOf(MailLoginMissing);
  });

  it('never prints the password', async () => {
    const login = new AppPasswordLogin('owner@example.test', async () => FAKE);
    await login.imapOptions();
    expect(JSON.stringify(login)).not.toContain('abcd');
  });
});
