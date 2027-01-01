// PROVISIONAL: parameter checks for the first-release action types (A7). The server repeats them.
import type { ActionType, FirstReleaseActionType, McpActionType } from '../contract.js';
import { ApiError } from '../errors.js';

type Params = Record<string, unknown>;

/**
 * Approved changes to Gmail that the mail runner carries out (B3). Approving one leaves it approved with
 * no outcome yet; the runner changes Gmail outside the approval and then writes done or failed.
 */
export const GMAIL_CHANGE_TYPES: readonly ActionType[] = [
  'mail.archive', 'mail.label_add', 'mail.label_remove', 'mail.mark_read', 'mail.mark_unread',
  'mail.trash', 'mail.delete_forever', 'mail.unspam',
];

/** Batch Clean-up Trash and its undo (B5): wait approved for MailCleanupRunner. */
export const MAIL_CLEANUP_TYPES: readonly ActionType[] = [
  'mail.trash_batch', 'mail.untrash_batch',
];

export function isMailCleanup(type: ActionType): boolean {
  return MAIL_CLEANUP_TYPES.includes(type);
}

export const MAIL_SEND_TYPES: readonly ActionType[] = ['mail.reply', 'mail.new', 'mail.forward'];
export const MAIL_DRAFT_TYPES: readonly ActionType[] = ['mail.save_draft'];
/** R3-13: DKIM-verified 3-tier unsubscribe action handled by MailActionRunner. */
export const MAIL_UNSUBSCRIBE_TYPES: readonly ActionType[] = ['mail.unsubscribe'];
/** Mac helper actions (D2/D4/D5/D6): wait approved for the paired Mac helper to execute and report. */
export const HELPER_ACTION_TYPES: readonly ActionType[] = ['pdf.file', 'file.cleanup', 'agent.handoff'];

export function isGmailChange(type: ActionType): boolean {
  return GMAIL_CHANGE_TYPES.includes(type);
}

export function isMailSend(type: ActionType): boolean {
  return MAIL_SEND_TYPES.includes(type);
}

export function isMailUnsubscribe(type: ActionType): boolean {
  return MAIL_UNSUBSCRIBE_TYPES.includes(type);
}

export function isHelperAction(type: ActionType): boolean {
  return HELPER_ACTION_TYPES.includes(type);
}

export function isMailRunnerAction(type: ActionType): boolean {
  return GMAIL_CHANGE_TYPES.includes(type)
    || MAIL_SEND_TYPES.includes(type)
    || MAIL_DRAFT_TYPES.includes(type)
    || MAIL_UNSUBSCRIBE_TYPES.includes(type);
}
type Check = (v: unknown) => boolean;

const text: Check = (v) => typeof v === 'string' && v.trim() !== '';
const headerText: Check = (v) => text(v) && !/[\r\n\u0000-\u001f\u007f]/.test(v as string);
const singleAddress: Check = (v) =>
  headerText(v) && (v as string) === (v as string).trim() && !/[,;]/.test(v as string);
const textOrNull: Check = (v) => v === null || text(v);
const bool: Check = (v) => typeof v === 'boolean';
const list = (each: Check, min = 0): Check => (v) =>
  Array.isArray(v) && v.length >= min && v.every(each);
export const MAX_TRASH_BATCH_SIZE = 50;
const uniqueTextsCapped = (max: number): Check => (v) =>
  list(text, 1)(v) && (v as string[]).length <= max && new Set(v as string[]).size === (v as string[]).length;
const oneOf = (...values: string[]): Check => (v) => typeof v === 'string' && values.includes(v);
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid: Check = (v) => typeof v === 'string' && UUID_TEXT.test(v);
const filedFile: Check = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const obj = v as Params;
  const keys = Object.keys(obj).sort().join();
  if (keys !== 'filed_by_action_id,path' && keys !== 'filed_by_action_id,path,sha256') return false;
  if (!text(obj.path) || !text(obj.filed_by_action_id)) return false;
  if (obj.sha256 !== undefined && (typeof obj.sha256 !== 'string' || !SHA256_HEX.test(obj.sha256))) return false;
  return true;
};

interface Shape { required: Record<string, Check>; optional?: Record<string, Check> }

const MAX_ATTACHMENT_COUNT = 10;
const MAX_SINGLE_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_SIZE = 18 * 1024 * 1024;

const stagedAttachmentItem: Check = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const obj = v as Params;
  const keys = Object.keys(obj).sort().join();
  if (keys !== 'filename,id,mime,sha256,size_bytes') return false;
  if (!uuid(obj.id)) return false;
  if (!headerText(obj.filename) || (obj.filename as string).length > 180) return false;
  if (typeof obj.sha256 !== 'string' || !SHA256_HEX.test(obj.sha256)) return false;
  if (
    typeof obj.size_bytes !== 'number'
    || !Number.isInteger(obj.size_bytes)
    || obj.size_bytes <= 0
    || obj.size_bytes > MAX_SINGLE_ATTACHMENT_SIZE
  ) {
    return false;
  }
  if (!headerText(obj.mime)) return false;
  return true;
};

const stagedAttachmentsList: Check = (v) => {
  if (!Array.isArray(v) || v.length > MAX_ATTACHMENT_COUNT) return false;
  let totalBytes = 0;
  for (const item of v) {
    if (!stagedAttachmentItem(item)) return false;
    totalBytes += (item as { size_bytes: number }).size_bytes;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_SIZE) return false;
  }
  return true;
};

const positiveIntUpTo90: Check = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 90;
const outgoing = { from_address: singleAddress, to: list(singleAddress, 1), subject: headerText, body: text };
const outgoingOptional = {
  cc: list(singleAddress),
  attachments: stagedAttachmentsList,
  retention: oneOf('keep_short_summary', 'keep_full_body', 'dont_retain', 'save_gmail_draft'),
  workspace: text,
  waiting_for_reply_days: positiveIntUpTo90,
  due_at: text,
};
const SHAPES: Record<FirstReleaseActionType | McpActionType, Shape> = {
  'mail.reply': { required: { mail_id: text, ...outgoing }, optional: outgoingOptional },
  'mail.new': { required: outgoing, optional: outgoingOptional },
  'mail.forward': { required: { mail_id: text, from_address: singleAddress, to: list(singleAddress, 1), body: text },
    optional: { subject: headerText, cc: list(singleAddress), attachments: stagedAttachmentsList } },
  'mail.archive': { required: { mail_id: text } },
  'mail.label_add': { required: { mail_id: text, label: text } },
  'mail.label_remove': { required: { mail_id: text, label: text } },
  'mail.mark_read': { required: { mail_id: text } },
  'mail.mark_unread': { required: { mail_id: text } },
  'mail.save_draft': { required: { mail_id: textOrNull, ...outgoing }, optional: { cc: list(singleAddress), attachments: stagedAttachmentsList } },
  'mail.trash': { required: { mail_id: text }, optional: { after_action_id: text, erase_content: bool } },
  'mail.delete_forever': { required: { mail_id: text }, optional: { after_action_id: text } },
  'mail.unspam': {
    required: { gmail_id: text },
    optional: {
      mail_id: text,
      sender: text,
      sender_domain: text,
      subject_preview: text,
      target_folder: oneOf('INBOX', '[Gmail]/All Mail'),
      uid: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0,
      auth_spf: text,
      auth_dkim: text,
      auth_dmarc: text,
    },
  },
  'mail.unsubscribe': {
    required: { mail_id: text, target_domain: headerText },
    optional: { from_address: singleAddress, create_mute_rule: bool },
  },
  'mail.trash_batch': { required: { mail_ids: uniqueTextsCapped(MAX_TRASH_BATCH_SIZE) } },
  'mail.untrash_batch': { required: { mail_ids: uniqueTextsCapped(MAX_TRASH_BATCH_SIZE), undoes_action_id: text } },
  'pdf.file': {
    required: { mail_id: text, attachment_name: text, attachment_hash: text, folder: text,
      naming: oneOf('iso_date_content'), file_name: textOrNull, password_protected: bool },
    optional: {
      target: oneOf('gdrive', 'mac', 'both'),
      fy_folder: text,
      workspace: text,
      category: text,
      permanent: bool,
    },
  },
  'file.cleanup': { required: { folder: text, files: list(filedFile, 1) }, optional: { device_id: uuid } },
  'agent.handoff': { required: { filed_action_id: text, document: oneOf('bank_statement', 'invoice') }, optional: { device_id: uuid } },
  'zoho.file_deal': {
    required: {
      deal_record_id: uuid,
      customer_name: text,
      sale_amount_paise: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
      vendor_cost_paise: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
      gst_fees_paise: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
      net_margin_paise: (v) => typeof v === 'number' && Number.isSafeInteger(v),
      currency: oneOf('INR'),
    },
    optional: {
      deal_title: text,
      invoice_number: text,
      po_number: text,
      phone_context_note: text,
    },
  },
  'doc.export_gdrive': {
    required: {
      source_record_id: uuid,
      title: text,
      format: oneOf('markdown', 'docx', 'google_doc'),
      folder: text,
      file_name: text,
      markdown_body: text,
    },
    optional: {
      gdrive_source_file_id: text,
      suggested_category: text,
    },
  },
  'mcp.capture': {
    required: {
      title: text,
      text: text,
      workspace: text,
      mcp_client_id: uuid,
    },
    optional: {
      tags: list(text),
      mcp_client_name: text,
    },
  },
  'mcp.task': {
    required: {
      title: text,
      workspace: text,
      mcp_client_id: uuid,
    },
    optional: {
      notes: (v) => typeof v === 'string',
      due_at: textOrNull,
      waiting_on: textOrNull,
      mcp_client_name: text,
    },
  },
  'mcp.reply_draft': {
    required: {
      mail_id: uuid,
      subject: headerText,
      body: text,
      workspace: text,
      mcp_client_id: uuid,
    },
    optional: {
      mcp_client_name: text,
    },
  },
  'context.update_diff': {
    required: {
      target_kind: oneOf('workspace', 'department'),
      workspace_key: (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(v),
      title: (v) => headerText(v) && (v as string).trim().length <= 120,
      before_text: (v) => typeof v === 'string',
      after_text: text,
      added_lines: list((v) => typeof v === 'string'),
      removed_lines: list((v) => typeof v === 'string'),
      rationale: text,
    },
    optional: {
      department_key: (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(v),
      base_record_id: (v) => v === null || uuid(v),
      base_version_id: (v) => v === null || uuid(v),
      source_record_ids: list(uuid),
    },
  },
  'creator.approve_production': {
    required: {
      episode_id: uuid,
      episode_code: (v) => typeof v === 'string' && /^EP\d{3,}$/.test(v),
      title: headerText,
      pillar: oneOf('wellness_healthcare', 'ai_in_healthcare', 'finance_for_doctors', 'health_and_spirituality'),
      visual_theme: oneOf('vox_paper', 'magnates_dark'),
      folder_path: (v) =>
        typeof v === 'string'
        && /^02_active_episodes\/[A-Za-z0-9_/-]+$/.test(v)
        && !v.includes('..'),
      scene_count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100,
      total_duration_seconds: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 30 && v <= 7200,
      avatar_screen_ratio: (v) => typeof v === 'number' && v >= 0 && v <= 1,
      estimated_heygen_credits: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
      max_credits_per_episode: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
      citation_check_passed: bool,
      verified_citations: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0,
      is_brand_deal: bool,
      disclosure_attached: bool,
      contains_synthetic_media: bool,
      sgi_disclosure_attached: bool,
      affiliate_count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10,
      storyboard_sha256: (v) => typeof v === 'string' && SHA256_HEX.test(v),
      docx_sha256: (v) => typeof v === 'string' && SHA256_HEX.test(v),
      target_platforms: list(oneOf('youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'), 1),
    },
    optional: {
      course_or_book_module: headerText,
    },
  },
  'creator.publish_episode': {
    required: {
      episode_id: uuid,
      episode_code: (v) => typeof v === 'string' && /^EP\d{3,}$/.test(v),
      title: headerText,
      folder_path: (v) =>
        typeof v === 'string'
        && /^02_active_episodes\/[A-Za-z0-9_/-]+$/.test(v)
        && !v.includes('..'),
      archive_path: (v) =>
        typeof v === 'string'
        && /^99_archive\/[A-Za-z0-9_/-]+$/.test(v)
        && !v.includes('..'),
      youtube_mp4_sha256: (v) => typeof v === 'string' && SHA256_HEX.test(v),
      social_posts_sha256: (v) => typeof v === 'string' && SHA256_HEX.test(v),
      astro_mdx_sha256: (v) => typeof v === 'string' && SHA256_HEX.test(v),
      shorts_count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 20,
      carousel_slides_count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 20,
      thumbnail_variants_count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5,
      contains_synthetic_media: bool,
      sgi_disclosure_attached: bool,
      is_brand_deal: bool,
      disclosure_attached: bool,
      target_platforms: list(oneOf('youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'), 1),
    },
  },
};

/**
 * A folder NamBox may never file into (design §7): Downloads or the Desktop, in any letter case
 * (Mac disks ignore case), and any path with a ".." step, which could climb back into them.
 */
export function isForbiddenFolder(path: string): boolean {
  if (typeof path !== 'string' || /[\u0000-\u001f\u007f]/.test(path)) return true;
  const cleaned = path.normalize('NFKC').replace(/\p{Cf}/gu, '').trim();
  if (!cleaned || /[\u0000-\u001f\u007f]/.test(cleaned)) return true;
  const rawSteps = cleaned.replaceAll('\\', '/').split('/');
  let meaningful = 0;
  for (let i = 0; i < rawSteps.length; i += 1) {
    const step = rawSteps[i]!.trim();
    if (!step) continue;
    if (meaningful === 0 && (step === '~' || /^[a-z]:$/i.test(step))) return true;
    meaningful += 1;
    if (step === '..' || step === '.' || step.includes(':') || /^(?:downloads|desktop)[\s.]*$/iu.test(step)) {
      return true;
    }
  }
  return meaningful === 0;
}

function invalid(message: string): ApiError {
  return new ApiError(422, 'invalid_params', message);
}

/**
 * Checks a first-release action's parameters and returns them in canonical form: batch mail lists are
 * sorted, so the same set of mails always gives the same action hash. Earlier action types pass through.
 */
export function checkActionParams(type: ActionType, params: Params): Params {
  const shape = (SHAPES as Partial<Record<ActionType, Shape>>)[type];
  if (!shape) return params;
  const allowed = { ...shape.required, ...shape.optional };
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(allowed, key)) throw invalid(`This action does not take "${key}"`);
  }
  for (const [key, check] of Object.entries(shape.required)) {
    if (!Object.hasOwn(params, key) || !check(params[key])) throw invalid(`"${key}" is missing or not valid`);
  }
  for (const [key, check] of Object.entries(shape.optional ?? {})) {
    if (Object.hasOwn(params, key) && !check(params[key])) throw invalid(`"${key}" is not valid`);
  }
  if (type === 'pdf.file') {
    if (isForbiddenFolder(params.folder as string)) throw invalid('PDFs are never filed into Downloads or the Desktop');
    if (params.password_protected === false && params.file_name === null) {
      throw invalid('A PDF without a password is approved with its full file name');
    }
    if (params.password_protected === true && params.file_name !== null) {
      throw invalid('A password-protected PDF is named after it is unlocked');
    }
  }
  if (type === 'zoho.file_deal') {
    const sale = params.sale_amount_paise as number;
    const cost = params.vendor_cost_paise as number;
    const gst = params.gst_fees_paise as number;
    const net = params.net_margin_paise as number;
    if (net !== sale - cost - gst) {
      throw invalid('net_margin_paise must equal sale_amount_paise - vendor_cost_paise - gst_fees_paise');
    }
    return { ...params, deal_record_id: (params.deal_record_id as string).toLowerCase() };
  }
  if (type === 'doc.export_gdrive') {
    if (isForbiddenFolder(params.folder as string)) {
      throw invalid('Documents are never exported into Downloads or the Desktop');
    }
    return { ...params, source_record_id: (params.source_record_id as string).toLowerCase() };
  }
  if (type === 'context.update_diff') {
    const targetKind = params.target_kind as 'workspace' | 'department';
    const hasDept = typeof params.department_key === 'string' && params.department_key.length > 0;
    if (targetKind === 'department' && !hasDept) {
      throw invalid('department_key is required when target_kind is "department"');
    }
    if (targetKind === 'workspace' && params.department_key !== undefined) {
      throw invalid('department_key must not be set when target_kind is "workspace"');
    }
    if ((params.before_text as string).trim() === (params.after_text as string).trim()) {
      throw invalid('after_text must differ from before_text');
    }
    const baseRec = params.base_record_id;
    const baseVer = params.base_version_id;
    if ((baseRec === null) !== (baseVer === null) && (baseRec !== undefined || baseVer !== undefined)) {
      throw invalid('base_record_id and base_version_id must either both be UUIDs or both be null');
    }
    const normalized: Params = { ...params };
    if (typeof baseRec === 'string') normalized.base_record_id = baseRec.toLowerCase();
    if (typeof baseVer === 'string') normalized.base_version_id = baseVer.toLowerCase();
    if (Array.isArray(params.source_record_ids)) {
      normalized.source_record_ids = [...new Set((params.source_record_ids as string[]).map((id) => id.toLowerCase()))].sort();
    }
    return normalized;
  }
  if (type === 'creator.approve_production') {
    if (params.citation_check_passed !== true) {
      throw invalid('Creator episode cannot be approved for production until citation checks pass (Decisions 45–47)');
    }
    if ((params.estimated_heygen_credits as number) > (params.max_credits_per_episode as number)) {
      throw invalid('Estimated HeyGen credits exceed the episode spending cap (Decision 138)');
    }
    if (params.is_brand_deal === true && params.disclosure_attached !== true) {
      throw invalid('Brand deal episodes require ASCI (India) / FTC (US) paid-partnership disclosure before approval (Decision 34)');
    }
    if (params.contains_synthetic_media === true && params.sgi_disclosure_attached !== true) {
      throw invalid('Synthetic media episodes require ASCI SGI / MeitY AI-labelling disclosure before approval');
    }
    return {
      ...params,
      episode_id: (params.episode_id as string).toLowerCase(),
      storyboard_sha256: (params.storyboard_sha256 as string).toLowerCase(),
      docx_sha256: (params.docx_sha256 as string).toLowerCase(),
    };
  }
  if (type === 'creator.publish_episode') {
    if (params.is_brand_deal === true && params.disclosure_attached !== true) {
      throw invalid('Brand deal episodes require ASCI (India) / FTC (US) paid-partnership disclosure before publishing (Decision 34)');
    }
    if (params.contains_synthetic_media === true && params.sgi_disclosure_attached !== true) {
      throw invalid('Synthetic media episodes require ASCI SGI / MeitY AI-labelling disclosure before publishing');
    }
    return {
      ...params,
      episode_id: (params.episode_id as string).toLowerCase(),
      youtube_mp4_sha256: (params.youtube_mp4_sha256 as string).toLowerCase(),
      social_posts_sha256: (params.social_posts_sha256 as string).toLowerCase(),
      astro_mdx_sha256: (params.astro_mdx_sha256 as string).toLowerCase(),
    };
  }
  if (type === 'mail.trash_batch' || type === 'mail.untrash_batch') {
    return { ...params, mail_ids: [...(params.mail_ids as string[])].sort() };
  }
  if (typeof params.device_id === 'string') {
    return { ...params, device_id: params.device_id.toLowerCase() };
  }
  return params;
}
