export {
  GMAIL_CHANGE_TYPES, MAIL_DRAFT_TYPES, MAIL_SEND_TYPES, MAIL_UNSUBSCRIBE_TYPES, MailActionRunner, type RunReport,
} from './runner.js';
export {
  MAIL_CLEANUP_TYPES, MailCleanupRunner, proposeUndoBatchTrash,
  type CleanupRunReport, type PerMailReceipt,
} from './cleanup.js';
export {
  createGmailSender, forwardSubject, messageKeyOf, proposeReply, replyFromAddress, replySubject,
  SENT_FOLDER, SmtpRefused, switchReplyFromAddress,
  type GmailSenderOptions, type MailSender, type OutgoingMessage, type ProposeReplyOptions,
  type SentCopy, type SwitchReplyFromOptions,
} from './send.js';
export {
  assertPublicHttpsUrl, executeUnsubscribe, parseSanitizedMailto, postPinnedHttpsOneClick, UnsubscribeSsrfError,
  type AssertPublicHttpsUrlOptions, type DnsLookupFn, type ExecuteUnsubscribeOptions,
  type SanitizedMailto, type UnsubscribeExecutionResult, type UnsubscribeMailContext,
  type UnsubscribeTier, type VerifiedPublicHttpsUrl,
} from './unsubscribe.js';
export {
  connectGmailWriter, DRAFTS, GmailRefused, type DraftMessage, type DraftSaved, type GmailChange,
  type GmailWriter,
} from './writer.js';
export {
  MailWorker, type MailWorkerOptions, type MailWorkerTickResult, type ManagedGmailWriter,
} from './worker.js';
export {
  ALLOWED_ATTACHMENT_EXTENSIONS,
  DEFAULT_STAGED_TTL_MS,
  MAX_ATTACHMENTS_PER_PROPOSAL,
  MAX_SINGLE_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  StagedAttachmentError,
  StagedAttachmentStore,
  sanitizeAttachmentFilename,
  validateAttachmentTypeAndMagic,
  type StagedAttachmentErrorCode,
  type StagedAttachmentMeta,
  type VerifiedAttachmentPayload,
} from './stagedAttachments.js';
