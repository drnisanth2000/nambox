// GB8 (V2-20, V2-25): + New -> Email / Reply proposal builder wired to verified Gmail send-as
// per workspace, 4 explicit retention choices, and optional Waiting for Reply (N days).
// HARD INVARIANT: Never sends email directly — always creates an approval-gated §11 ActionProposal.
// When retention is `dont_retain`, zero body or summary is stored in NamBox canonical fields.
import { randomUUID } from 'node:crypto';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import type { CanonicalFieldsPatch } from './types.js';

export type EmailRetentionChoice =
  | 'keep_short_summary'
  | 'keep_full_body'
  | 'dont_retain'
  | 'save_gmail_draft';

export const EMAIL_RETENTION_CHOICES: readonly EmailRetentionChoice[] = [
  'keep_short_summary',
  'keep_full_body',
  'dont_retain',
  'save_gmail_draft',
] as const;

export interface VerifiedSendAsIdentity {
  workspace: string;
  address: string;
  display_name: string;
  verified: true;
}

export interface ComposeEmailRequest {
  mode: 'new' | 'reply';
  reply_to_mail_id?: string | null;
  workspace: string;
  from_address: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  retention: EmailRetentionChoice;
  waiting_for_reply_days?: number | null;
}

export interface ComposeEmailPlan {
  action_type: 'mail.new' | 'mail.reply' | 'mail.save_draft';
  action_params: Record<string, unknown>;
  retention: EmailRetentionChoice;
  retained_body: boolean;
  retained_summary: boolean;
  canonical_retention_fields: CanonicalFieldsPatch;
  waiting_for_reply_days: number | null;
  due_at: string | null;
  audit_metadata: {
    mode: 'new' | 'reply';
    workspace: string;
    retention: EmailRetentionChoice;
    retention_mode: 'normal' | 'ephemeral';
    has_waiting_for_reply: boolean;
  };
  action_proposal?: ActionProposal;
}

export class ComposeValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ComposeValidationError';
    this.code = code;
  }
}

export const DEFAULT_SYNTHETIC_SEND_AS: readonly VerifiedSendAsIdentity[] = [
  {
    workspace: 'Personal',
    address: 'personal@example.test',
    display_name: 'Personal Mailbox',
    verified: true,
  },
  {
    workspace: 'Company',
    address: 'company@example.test',
    display_name: 'Company Operations',
    verified: true,
  },
  {
    workspace: 'Clinic',
    address: 'clinic@example.test',
    display_name: 'Clinic Desk',
    verified: true,
  },
];

const SIMPLE_EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;

function normalizeEmail(addr: string): string {
  return addr.trim().toLowerCase();
}

function isSafeHeaderText(value: string): boolean {
  return value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function isSafeSingleAddress(value: string): boolean {
  return isSafeHeaderText(value) && SIMPLE_EMAIL_RE.test(value.trim());
}

function buildShortSummary(subject: string, body: string): string {
  const firstLine = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? '';
  const combined = firstLine ? `${subject.trim()} — ${firstLine}` : subject.trim();
  return combined.length > 180 ? `${combined.slice(0, 177).trimEnd()}…` : combined;
}

/**
 * Validates verified Gmail send-as per workspace, recipients, retention choice, and
 * optional Waiting for Reply (N days), then builds a §11 proposal plan.
 * Never sends email directly.
 */
export function buildComposeEmailPlan(
  req: ComposeEmailRequest,
  verifiedIdentities: readonly VerifiedSendAsIdentity[],
  nowMs: number = Date.now(),
): ComposeEmailPlan {
  if (req.mode !== 'new' && req.mode !== 'reply') {
    throw new ComposeValidationError('invalid_mode', 'Compose mode must be "new" or "reply".');
  }
  if (req.mode === 'reply' && (!req.reply_to_mail_id || !req.reply_to_mail_id.trim())) {
    throw new ComposeValidationError('missing_reply_target', 'Reply mode requires reply_to_mail_id.');
  }
  if (!EMAIL_RETENTION_CHOICES.includes(req.retention)) {
    throw new ComposeValidationError('invalid_retention', 'Choose one of the 4 supported retention options.');
  }

  const workspace = req.workspace.trim();
  if (!isSafeSingleAddress(req.from_address)) {
    throw new ComposeValidationError('invalid_from', 'From address must be a valid single email address without control characters.');
  }
  const fromNorm = normalizeEmail(req.from_address);
  const matchedIdentity = verifiedIdentities.find(
    (id) =>
      id.verified
      && id.workspace.trim().toLowerCase() === workspace.toLowerCase()
      && normalizeEmail(id.address) === fromNorm,
  );
  if (!matchedIdentity) {
    throw new ComposeValidationError(
      'unverified_send_as',
      `From address "${req.from_address}" is not a verified Gmail send-as address for workspace "${workspace}".`,
    );
  }

  const toRaw = req.to.map((a) => a.trim()).filter(Boolean);
  if (toRaw.length === 0 || !toRaw.every(isSafeSingleAddress)) {
    throw new ComposeValidationError('invalid_recipients', 'Provide at least one valid recipient email address.');
  }
  const toList = toRaw.map(normalizeEmail);

  const ccRaw = (req.cc ?? []).map((a) => a.trim()).filter(Boolean);
  if (!ccRaw.every(isSafeSingleAddress)) {
    throw new ComposeValidationError('invalid_cc', 'All Cc addresses must be valid email addresses.');
  }
  const ccList = ccRaw.map(normalizeEmail);

  const subject = req.subject.trim();
  if (!isSafeHeaderText(subject)) {
    throw new ComposeValidationError('missing_subject', 'Subject is required and must not contain line breaks or control characters.');
  }
  const body = req.body.trim();
  if (!body) {
    throw new ComposeValidationError('missing_body', 'Message body is required.');
  }

  let waitingDays: number | null = null;
  let dueAt: string | null = null;
  if (req.waiting_for_reply_days !== undefined && req.waiting_for_reply_days !== null) {
    if (
      typeof req.waiting_for_reply_days !== 'number'
      || !Number.isInteger(req.waiting_for_reply_days)
      || req.waiting_for_reply_days < 1
      || req.waiting_for_reply_days > 90
    ) {
      throw new ComposeValidationError(
        'invalid_waiting_days',
        'Waiting for Reply days must be an integer between 1 and 90.',
      );
    }
    waitingDays = req.waiting_for_reply_days;
    dueAt = new Date(nowMs + waitingDays * 24 * 60 * 60 * 1000).toISOString();
  }

  const actionType: ComposeEmailPlan['action_type'] = req.retention === 'save_gmail_draft'
    ? 'mail.save_draft'
    : req.mode === 'reply'
      ? 'mail.reply'
      : 'mail.new';

  // Strictly match checkActionParams (web/src/api/core/actions.ts):
  // mail.new / mail.reply accept typed retention, workspace, waiting_for_reply_days, and due_at so
  // MailOutRunner enforces retention, workspace tags, and Waiting for Reply on the canonical sent record.
  const outgoingBase: Record<string, unknown> = {
    from_address: matchedIdentity.address,
    to: toList,
    ...(ccList.length > 0 ? { cc: ccList } : {}),
    subject,
    body,
  };
  const sendMeta: Record<string, unknown> = {
    retention: req.retention,
    workspace: matchedIdentity.workspace,
    ...(waitingDays !== null ? { waiting_for_reply_days: waitingDays, due_at: dueAt } : {}),
  };

  const actionParams: Record<string, unknown> = actionType === 'mail.reply'
    ? { mail_id: req.reply_to_mail_id!.trim(), ...outgoingBase, ...sendMeta }
    : actionType === 'mail.save_draft'
      ? { mail_id: req.reply_to_mail_id?.trim() ?? null, ...outgoingBase }
      : { ...outgoingBase, ...sendMeta };

  const isDontRetain = req.retention === 'dont_retain';
  const retainedBody = req.retention === 'keep_full_body';
  const retainedSummary = req.retention === 'keep_short_summary';

  // V2-20 / V2-25 invariant: Don't Retain stores ZERO body and ZERO summary (minimal audit metadata only).
  const canonicalRetentionFields: CanonicalFieldsPatch = isDontRetain
    ? {
        retention_mode: 'ephemeral',
        retention_choice: 'dont_retain',
        workspaces: [matchedIdentity.workspace],
        workspace_tags: [matchedIdentity.workspace],
        ...(waitingDays !== null ? { waiting_on: 'Waiting for Reply', due_at: dueAt } : {}),
      }
    : {
        retention_mode: 'normal',
        retention_choice: req.retention,
        workspaces: [matchedIdentity.workspace],
        workspace_tags: [matchedIdentity.workspace],
        ...(retainedSummary ? { kept_summary: buildShortSummary(subject, body) } : {}),
        ...(retainedBody ? { kept_full_body: true } : {}),
        ...(waitingDays !== null ? { waiting_on: 'Waiting for Reply', due_at: dueAt } : {}),
      };

  return {
    action_type: actionType,
    action_params: actionParams,
    retention: req.retention,
    retained_body: retainedBody,
    retained_summary: retainedSummary,
    canonical_retention_fields: canonicalRetentionFields,
    waiting_for_reply_days: waitingDays,
    due_at: dueAt,
    audit_metadata: {
      mode: req.mode,
      workspace: matchedIdentity.workspace,
      retention: req.retention,
      retention_mode: isDontRetain ? 'ephemeral' : 'normal',
      has_waiting_for_reply: waitingDays !== null,
    },
  };
}

/**
 * Validates and submits a pending §11 ActionProposal for `+ New -> Email` / Reply.
 * Never sends email directly without owner approval.
 */
export async function proposeComposeEmail(input: {
  request: ComposeEmailRequest;
  verifiedIdentities: readonly VerifiedSendAsIdentity[];
  records?: Pick<NamBoxApi, 'createActionProposal'>;
  idempotencyKey?: string;
  nowMs?: number;
}): Promise<ComposeEmailPlan> {
  const plan = buildComposeEmailPlan(input.request, input.verifiedIdentities, input.nowMs);
  if (input.records) {
    const rationale = plan.action_type === 'mail.save_draft'
      ? `Save draft via verified send-as (${plan.audit_metadata.workspace})`
      : `Send ${plan.audit_metadata.mode} email via verified send-as (${plan.audit_metadata.workspace}, retention: ${plan.retention})`;
    const aboutRecordId = input.request.reply_to_mail_id?.trim() || null;
    const key = input.idempotencyKey ?? `compose-${plan.action_type}-${randomUUID()}`;
    const proposal = plan.action_type === 'mail.reply'
      ? await input.records.createActionProposal(
          'mail.reply',
          plan.action_params as unknown as ActionParamsByType['mail.reply'],
          rationale,
          aboutRecordId,
          key,
        )
      : plan.action_type === 'mail.save_draft'
        ? await input.records.createActionProposal(
            'mail.save_draft',
            plan.action_params as unknown as ActionParamsByType['mail.save_draft'],
            rationale,
            aboutRecordId,
            key,
          )
        : await input.records.createActionProposal(
            'mail.new',
            plan.action_params as unknown as ActionParamsByType['mail.new'],
            rationale,
            aboutRecordId,
            key,
          );
    return { ...plan, action_proposal: proposal };
  }
  return plan;
}
