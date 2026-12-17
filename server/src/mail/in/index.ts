export {
  connectGmail, type FetchedMail, type FolderState, type MailClient, type ObservedMail, type ReadOnlyFolder, type Whereabouts,
} from './client.js';
export {
  MailImporter, stateOf, type Gate, type GateVerdict, type GmailState, type ImportReport, type MailImporterOptions,
  type MailLocation,
} from './import.js';
export { AttachmentTooLargeError, fetchGmailAttachment, MAX_ATTACHMENT_BYTES } from './attachment.js';
export { parseMail, type AttachmentInfo, type ParsedMail } from './parse.js';
