export {
  classifyFolderKind, connectGmail, detectCategoryFromLabels, isSystemFolder, ownLabels,
  type FetchedMail, type FolderState, type GmailCategory, type GmailFolderKind, type MailClient,
  type ObservedMail, type ReadOnlyFolder, type Whereabouts,
} from './client.js';
export {
  backfillMissingRecipients, MailImporter, stateOf, type BackfillRecipientsReport, type Gate, type GateVerdict,
  type GmailState, type ImportReport, type MailImporterOptions, type MailLocation,
} from './import.js';
export { AttachmentTooLargeError, fetchGmailAttachment, MAX_ATTACHMENT_BYTES } from './attachment.js';
export { parseMail, resolveGmailCategory, type AttachmentInfo, type ParsedMail } from './parse.js';
