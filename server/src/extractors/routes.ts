// GB8 (V2-18..V2-22, V2-25): HTTP routes mounted under `/api/v1/workflows/*`.
// All state-changing actions remain approval-gated via §11 proposals; ephemeral digests
// live in a bounded-TTL cache deterministically flushed on Ignore & Bin, TTL expiry, or logout.
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { NamBoxApi } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  ComposeValidationError,
  type EmailRetentionChoice,
  proposeComposeEmail,
  type VerifiedSendAsIdentity,
} from './composeEmail.js';
import { proposeExtractedFields, runZeroAiExtractors } from './index.js';
import {
  matchReceiptAndBuildClosureProposal,
  type OpenLoopRecordSnapshot,
} from './openLoops.js';
import {
  buildReadDigestBullets,
  EphemeralDigestCache,
  prepareIgnoreAndBin,
} from './readDigest.js';
import type { ExtractableMessage } from './types.js';
import {
  buildPersonalUpiNotePatch,
  UpiWorkspaceIsolationError,
} from './upi.js';

export interface WorkflowRouteDeps {
  records?: Pick<NamBoxApi, 'createProposal' | 'createActionProposal'>;
  tenantId?: string;
  digestCache?: EphemeralDigestCache;
  sendAsIdentities?: readonly VerifiedSendAsIdentity[] | (() => Promise<readonly VerifiedSendAsIdentity[]> | readonly VerifiedSendAsIdentity[]);
  trustedActionDomains?: readonly string[];
  /** Fired after a record proposal (UPI note / Open Loop closure / Extraction) is created. */
  onRecordProposalCreated?: () => void;
  /** Fired after an action proposal (Ignore & Bin / Compose Email) is created. */
  onActionProposalCreated?: () => void;
}

async function readJsonObject(
  c: Context,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return {
      ok: false,
      response: c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400),
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

function toExtractableMessage(body: Record<string, unknown>): ExtractableMessage {
  const sender = typeof body.sender === 'string' ? body.sender : '';
  const subject = typeof body.subject === 'string' ? body.subject : '';
  const textBody = typeof body.body === 'string' ? body.body : '';
  if (!sender.trim() || (!subject.trim() && !textBody.trim())) {
    throw new ApiError(422, 'invalid_params', 'sender and at least one of subject or body are required');
  }
  const attachments = Array.isArray(body.attachments)
    ? body.attachments
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string'))
        .map((a) => ({
          name: String(a.name),
          ...(typeof a.mime_type === 'string' ? { mime_type: a.mime_type } : {}),
          ...(typeof a.size_bytes === 'number' ? { size_bytes: a.size_bytes } : {}),
        }))
    : undefined;
  return {
    ...(typeof body.record_id === 'string' ? { record_id: body.record_id } : {}),
    sender,
    ...(typeof body.recipient === 'string' ? { recipient: body.recipient } : {}),
    subject,
    body: textBody,
    ...(typeof body.received_at === 'string' ? { received_at: body.received_at } : {}),
    ...(typeof body.workspace === 'string' ? { workspace: body.workspace } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

/**
 * Mounts GB8 daily workflow routes under `/api/v1/workflows/*`:
 * - POST `/workflows/extract`
 * - POST `/workflows/digest`
 * - POST `/workflows/digest/:recordId/ignore-bin`
 * - POST `/workflows/upi/note`
 * - POST `/workflows/open-loops/match-receipt`
 * - GET  `/workflows/send-as`
 * - POST `/workflows/compose/propose`
 */
export function mountWorkflowRoutes(api: Hono, deps: WorkflowRouteDeps = {}): EphemeralDigestCache {
  const digestCache = deps.digestCache ?? new EphemeralDigestCache();
  const tenantId = deps.tenantId ?? 'default-tenant';

  // Fail closed to `[]` whenever sendAsIdentities is omitted or empty (never expose synthetic addresses in production).
  const resolveSendAs = async (): Promise<readonly VerifiedSendAsIdentity[]> => {
    if (deps.sendAsIdentities === undefined) return [];
    return typeof deps.sendAsIdentities === 'function'
      ? await deps.sendAsIdentities()
      : deps.sendAsIdentities;
  };

  api.post('/workflows/extract', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const msg = toExtractableMessage(parsed.value);
    const result = runZeroAiExtractors(msg, {
      ...(deps.trustedActionDomains ? { trustedActionDomains: deps.trustedActionDomains } : {}),
    });
    let proposal = undefined;
    if (
      parsed.value.propose === true
      && deps.records
      && typeof parsed.value.record_id === 'string' && parsed.value.record_id.trim()
      && typeof parsed.value.base_version_id === 'string' && parsed.value.base_version_id.trim()
    ) {
      const created = await proposeExtractedFields(deps.records, {
        recordId: parsed.value.record_id.trim(),
        baseVersionId: parsed.value.base_version_id.trim(),
        bundle: result,
        ...(c.req.header('idempotency-key') ? { idempotencyKey: c.req.header('idempotency-key')! } : {}),
      });
      if (created) {
        proposal = created;
        deps.onRecordProposalCreated?.();
      }
    }
    return c.json({ ...result, ...(proposal ? { proposal } : {}) });
  });

  api.post('/workflows/digest', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const recordId = typeof body.record_id === 'string' ? body.record_id.trim() : '';
    const subject = typeof body.subject === 'string' ? body.subject : '';
    const textBody = typeof body.body === 'string' ? body.body : '';
    if (!recordId || (!subject.trim() && !textBody.trim())) {
      throw new ApiError(422, 'invalid_params', 'record_id and subject or body are required');
    }
    const bullets = buildReadDigestBullets({ subject, body: textBody });
    const digest = digestCache.put(tenantId, recordId, bullets);
    return c.json(digest);
  });

  api.post('/workflows/digest/:recordId/ignore-bin', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const recordId = c.req.param('recordId').trim();
    if (!recordId) {
      throw new ApiError(422, 'invalid_params', 'recordId is required');
    }
    const idempotencyKey = c.req.header('idempotency-key') ?? undefined;
    const plan = await prepareIgnoreAndBin({
      tenantId,
      recordId,
      digestCache,
      ...(deps.records ? { records: deps.records } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (plan.action_proposal) deps.onActionProposalCreated?.();
    return c.json(plan);
  });

  api.post('/workflows/upi/note', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const recordId = typeof body.record_id === 'string' ? body.record_id.trim() : '';
    const baseVersionId = typeof body.base_version_id === 'string' ? body.base_version_id.trim() : '';
    const workspace = typeof body.workspace === 'string' ? body.workspace : 'Personal';
    const note = typeof body.note === 'string' ? body.note : '';
    const category = typeof body.category === 'string' ? body.category : 'Other';
    if (!recordId || !baseVersionId) {
      throw new ApiError(422, 'invalid_params', 'record_id and base_version_id are required');
    }
    try {
      const patch = buildPersonalUpiNotePatch({ workspace, note, category });
      let proposal = undefined;
      if (deps.records) {
        proposal = await deps.records.createProposal(
          {
            origin: 'rule',
            rationale: `Save Personal UPI note and category (${category})`,
            items: [
              {
                record_id: recordId,
                base_version_id: baseVersionId,
                set: patch,
              },
            ],
          },
          c.req.header('idempotency-key') ?? `upi-note-${recordId}-${randomUUID()}`,
        );
        deps.onRecordProposalCreated?.();
      }
      return c.json({
        record_id: recordId,
        workspace: 'Personal',
        canonical_fields: patch,
        ...(proposal ? { proposal } : {}),
      });
    } catch (err) {
      if (err instanceof UpiWorkspaceIsolationError) {
        return c.json({ code: err.code, message: err.message }, 422);
      }
      throw err;
    }
  });

  api.post('/workflows/open-loops/match-receipt', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (!body.receipt || typeof body.receipt !== 'object' || Array.isArray(body.receipt)) {
      throw new ApiError(422, 'invalid_params', 'receipt object is required');
    }
    if (!Array.isArray(body.open_loops)) {
      throw new ApiError(422, 'invalid_params', 'open_loops array is required');
    }
    const receipt = toExtractableMessage(body.receipt as Record<string, unknown>);
    const openLoops: OpenLoopRecordSnapshot[] = body.open_loops
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
      .map((x) => ({
        record_id: String(x.record_id ?? ''),
        base_version_id: String(x.base_version_id ?? ''),
        workspace: String(x.workspace ?? 'Personal'),
        expected_merchant: String(x.expected_merchant ?? ''),
        action_link_domain: String(x.action_link_domain ?? ''),
        expected_amount_inr: typeof x.expected_amount_inr === 'number' ? x.expected_amount_inr : null,
        reference_id: typeof x.reference_id === 'string' ? x.reference_id : null,
      }))
      .filter((x) => x.record_id && x.base_version_id && x.action_link_domain);

    const match = matchReceiptAndBuildClosureProposal(receipt, openLoops);
    if (!match) {
      return c.json({ matched: false });
    }
    let proposal = undefined;
    if (deps.records) {
      proposal = await deps.records.createProposal(
        match.closure_proposal,
        c.req.header('idempotency-key') ?? `close-loop-${match.open_loop_record_id}-${randomUUID()}`,
      );
      deps.onRecordProposalCreated?.();
    }
    return c.json({
      matched: true,
      ...match,
      ...(proposal ? { proposal } : {}),
    });
  });

  api.get('/workflows/send-as', async (c) => {
    const identities = await resolveSendAs();
    return c.json({ identities });
  });

  api.post('/workflows/compose/propose', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const to = Array.isArray(body.to) && body.to.every((x): x is string => typeof x === 'string') ? body.to : [];
    const cc = Array.isArray(body.cc) && body.cc.every((x): x is string => typeof x === 'string') ? body.cc : undefined;

    try {
      const identities = await resolveSendAs();
      const idempotencyKey = c.req.header('idempotency-key') ?? undefined;
      const plan = await proposeComposeEmail({
        request: {
          mode: body.mode === 'reply' ? 'reply' : 'new',
          ...(typeof body.reply_to_mail_id === 'string' ? { reply_to_mail_id: body.reply_to_mail_id } : {}),
          workspace: typeof body.workspace === 'string' ? body.workspace : '',
          from_address: typeof body.from_address === 'string' ? body.from_address : '',
          to,
          ...(cc ? { cc } : {}),
          subject: typeof body.subject === 'string' ? body.subject : '',
          body: typeof body.body === 'string' ? body.body : '',
          retention: body.retention as EmailRetentionChoice,
          ...(typeof body.waiting_for_reply_days === 'number'
            ? { waiting_for_reply_days: body.waiting_for_reply_days }
            : {}),
        },
        verifiedIdentities: identities,
        ...(deps.records ? { records: deps.records } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      if (plan.action_proposal) deps.onActionProposalCreated?.();
      return c.json(plan);
    } catch (err) {
      if (err instanceof ComposeValidationError) {
        return c.json({ code: err.code, message: err.message }, 422);
      }
      throw err;
    }
  });

  return digestCache;
}
