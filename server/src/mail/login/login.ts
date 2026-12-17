// B1, the mail login (design §3): one interface hides how NamBox signs in to Gmail, so OAuth can
// replace the app password later without touching the mail reader.
import type { SecretStore } from '../../secrets/index.js';

/** What the IMAP library needs to connect. The password lives here only for the connect call. */
export interface ImapConnectOptions {
  host: string;
  port: number;
  secure: true;
  auth: { user: string; pass: string } | { user: string; accessToken: string };
}

export interface MailLogin {
  readonly method: 'app_password' | 'oauth';
  /** Fresh each time: read from the sealed store, never cached by the login. */
  imapOptions(): Promise<ImapConnectOptions>;
  /** SMTP connection options using the same credentials (B4). */
  smtpOptions?(): Promise<ImapConnectOptions>;
}

/** Reads one sealed secret by name (A6's SecretStore.get, bound to the tenant). */
export type ReadSecret = (name: string) => Promise<string | null>;

/** The app password has not been saved yet. The message never carries a secret. */
export class MailLoginMissing extends Error {
  constructor() {
    super('no Gmail app password is saved yet');
    this.name = 'MailLoginMissing';
  }
}

export const GMAIL_IMAP = { host: 'imap.gmail.com', port: 993 } as const;
export const GMAIL_SMTP = { host: 'smtp.gmail.com', port: 465 } as const;
export const APP_PASSWORD_SECRET = 'gmail_app_password';

/** Gmail with an app password (approach A). The address is the owner's own, set at first-run setup. */
export class AppPasswordLogin implements MailLogin {
  readonly method = 'app_password' as const;

  constructor(
    private readonly address: string,
    private readonly readSecret: ReadSecret,
  ) {
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) throw new Error('the Gmail address does not look like an address');
  }

  async imapOptions(): Promise<ImapConnectOptions> {
    const stored = await this.readSecret(APP_PASSWORD_SECRET);
    // Google shows app passwords in groups of four; the spaces are not part of it.
    const pass = stored?.replace(/\s+/g, '') ?? '';
    if (!pass) throw new MailLoginMissing();
    return { ...GMAIL_IMAP, secure: true, auth: { user: this.address, pass } };
  }

  async smtpOptions(): Promise<ImapConnectOptions> {
    const imap = await this.imapOptions();
    return { ...GMAIL_SMTP, secure: true, auth: imap.auth };
  }

  /** Never print the password, even by accident. */
  toJSON(): { method: string } {
    return { method: this.method };
  }
}

/** The app-password login for one tenant, reading the password from A6's sealed store. */
export function gmailLogin(store: SecretStore, tenantId: string, address: string): AppPasswordLogin {
  return new AppPasswordLogin(address, (name) => store.get(tenantId, name));
}
