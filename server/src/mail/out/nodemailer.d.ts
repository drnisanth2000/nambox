// Minimal local declarations for nodemailer (approved dependency; avoids adding @types/nodemailer).
declare module 'nodemailer' {
  export interface TransportAuth {
    user: string;
    pass?: string;
    accessToken?: string;
  }
  export interface SmtpTransportOptions {
    host: string;
    port: number;
    secure: boolean;
    auth: TransportAuth;
    logger?: boolean;
    debug?: boolean;
  }
  export interface MailAttachment {
    filename: string;
    content: Buffer;
    contentType?: string;
  }
  export interface SendMailOptions {
    from?: string;
    to?: string | string[];
    cc?: string | string[];
    subject?: string;
    text?: string;
    messageId?: string;
    inReplyTo?: string;
    references?: string | string[];
    attachments?: MailAttachment[];
  }
  export interface SentMessageInfo {
    messageId: string;
    accepted?: string[];
    rejected?: string[];
    response?: string;
  }
  export interface Transporter {
    sendMail(options: SendMailOptions): Promise<SentMessageInfo>;
    close(): void;
  }
  export function createTransport(options: SmtpTransportOptions): Transporter;
  const nodemailer: { createTransport: typeof createTransport };
  export default nodemailer;
}

declare module 'nodemailer/lib/mail-composer' {
  export interface ComposerMailOptions {
    from?: string;
    to?: string | string[];
    cc?: string | string[];
    subject?: string;
    text?: string;
    messageId?: string;
    inReplyTo?: string;
    references?: string | string[];
    attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  }
  export default class MailComposer {
    constructor(mail: ComposerMailOptions);
    compile(): { build(): Promise<Buffer> };
  }
}
