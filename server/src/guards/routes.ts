// GB7 HTTP routes mounted under /api/v1/guards/*:
//   POST /api/v1/guards/dedup/check
//   POST /api/v1/guards/dedup/decide
//   POST /api/v1/guards/mixed-sender/check
//   GET  /api/v1/guards/spam-rescue
//   POST /api/v1/guards/spam-rescue/scan
//   POST /api/v1/guards/spam-rescue/propose-unspam
//   POST /api/v1/guards/spam-rescue/:id/approve
//   POST /api/v1/guards/spam-rescue/dismiss
import type { Context, Hono } from 'hono';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  checkHistoryDedup,
  type DecisionModelTieBreaker,
  type DedupChoiceId,
  type DedupHistoryCandidate,
  type DedupMailInput,
  type RecordDedupDecisionInput,
  type RecordDedupDecisionResult,
} from './historyDedup.js';
import {
  evaluateMixedSenderGuard,
  type MailDisposition,
  type MixedSenderSubIntent,
} from './mixedSender.js';
import {
  SpoofedSenderBlockedError,
  type SpamRescueCandidate,
  type SpamRescueScanResult,
  type UnspamProposalResult,
} from './spamRescue.js';

export interface GuardsRouteDeps {
  /** Loads 90-day history candidates from canonical records when not passed inline. */
  loadDedupCandidates?: () => Promise<DedupHistoryCandidate[]>;
  /** Optional L3 borderline Decision Model tie-breaker hook (skipped for PHI records). */
  decisionModelTieBreaker?: DecisionModelTieBreaker;
  /** Records owner's 3-option dedup decision onto canonical action_proposals + audit_events. */
  recordDedupDecision?: (input: RecordDedupDecisionInput) => Promise<RecordDedupDecisionResult>;
  /** Configured trusted senders (emails or domains) for Mixed-Sender Guard. */
  trustedSenders?: readonly string[];
  /** Returns latest cached/scanned Spam Rescue Watchdog result. */
  getSpamRescueState?: () => Promise<SpamRescueScanResult>;
  /** Runs an on-demand read-only EXAMINE scan of [Gmail]/Spam. */
  scanSpamRescue?: () => Promise<SpamRescueScanResult>;
  /**
   * Server-side lookup for a spam rescue candidate from the latest read-only scan cache.
   * Ensures `/guards/spam-rescue/propose-unspam` NEVER trusts client-supplied `spoof_status`
   * or `rescue_recommended` flags.
   */
  lookupSpamCandidate?: (candidateId: string) => Promise<SpamRescueCandidate | null>;
  /** Creates a pending §11 `mail.unspam` proposal from a server-verified candidate. */
  proposeUnspam?: (candidate: SpamRescueCandidate) => Promise<UnspamProposalResult>;
  /** Approves a pending §11 `mail.unspam` proposal with exact `shown_action_hash`. */
  approveUnspam?: (proposalId: string, shownActionHash: string) => Promise<UnspamProposalResult>;
  /** Dismisses a spam rescue candidate from the quiet review pill. */
  dismissSpamCandidate?: (candidateId: string) => Promise<{ dismissed: boolean; candidate_id: string }>;
  /** Deterministically flushes the disposable SpamRescueScanCache on logout, 401, or device revocation (V2-25). */
  clearSpamCache?: () => void;
  /** Optional notification hook when a pending action proposal is created/updated. */
  onActionChanged?: () => void;
}

const VALID_DEDUP_CHOICES = new Set<DedupChoiceId>(['delete_only', 'update_and_delete', 'not_duplicate']);
const VALID_DISPOSITIONS = new Set<MailDisposition>(['keep', 'archive', 'bin', 'spam']);
const VALID_SUB_INTENTS = new Set<MixedSenderSubIntent>(['transactional', 'promotional', 'informational']);

async function parseJsonBody(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(422, 'invalid_params', 'The request body must be valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'This guard service is not configured yet' }, 501);
}

function stringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === 'string');
}

function parseDedupMailInput(raw: unknown): DedupMailInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'incoming mail object is required');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.subject !== 'string' || typeof obj.sender !== 'string') {
    throw new ApiError(422, 'invalid_params', 'incoming.subject and incoming.sender are required');
  }
  const anchors = stringArray(obj.anchor_keys);
  const hashes = stringArray(obj.attachment_hashes);
  return {
    ...(typeof obj.record_id === 'string' ? { record_id: obj.record_id } : {}),
    subject: obj.subject,
    ...(typeof obj.body_text === 'string' ? { body_text: obj.body_text } : {}),
    sender: obj.sender,
    ...(typeof obj.thread_id === 'string' || obj.thread_id === null ? { thread_id: obj.thread_id } : {}),
    occurred_at: typeof obj.occurred_at === 'string' ? obj.occurred_at : new Date().toISOString(),
    ...(typeof obj.period_key === 'string' || obj.period_key === null ? { period_key: obj.period_key } : {}),
    ...(anchors ? { anchor_keys: anchors } : {}),
    ...(hashes ? { attachment_hashes: hashes } : {}),
    ...(typeof obj.phi === 'boolean' ? { phi: obj.phi } : {}),
  };
}

/**
 * Mounts GB7 guard routes under `/guards/*` on the `/api/v1` Hono router.
 */
export function mountGuardRoutes(api: Hono, deps: GuardsRouteDeps = {}): void {
  api.post('/guards/dedup/check', async (c) => {
    const body = await parseJsonBody(c);
    const incoming = parseDedupMailInput(body.incoming ?? body);
    let history: DedupHistoryCandidate[] = [];
    if (Array.isArray(body.history)) {
      history = body.history
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .filter((item) => typeof item.record_id === 'string' && typeof item.subject === 'string' && typeof item.sender === 'string')
        .map((item) => {
          const anchors = stringArray(item.anchor_keys);
          const hashes = stringArray(item.attachment_hashes);
          return {
            record_id: item.record_id as string,
            subject: item.subject as string,
            ...(typeof item.body_text === 'string' ? { body_text: item.body_text } : {}),
            sender: item.sender as string,
            ...(typeof item.thread_id === 'string' || item.thread_id === null ? { thread_id: item.thread_id } : {}),
            occurred_at: typeof item.occurred_at === 'string' ? item.occurred_at : new Date().toISOString(),
            ...(typeof item.period_key === 'string' || item.period_key === null ? { period_key: item.period_key } : {}),
            ...(anchors ? { anchor_keys: anchors } : {}),
            ...(hashes ? { attachment_hashes: hashes } : {}),
            ...(typeof item.phi === 'boolean' ? { phi: item.phi } : {}),
          };
        });
    } else if (deps.loadDedupCandidates) {
      history = await deps.loadDedupCandidates();
    }

    const result = await checkHistoryDedup(incoming, history, {
      ...(deps.decisionModelTieBreaker ? { decisionModelTieBreaker: deps.decisionModelTieBreaker } : {}),
    });
    return c.json(result);
  });

  api.post('/guards/dedup/decide', async (c) => {
    if (!deps.recordDedupDecision) return notBuilt(c);
    const body = await parseJsonBody(c);
    const incomingRecordId = typeof body.incoming_record_id === 'string' ? body.incoming_record_id.trim() : '';
    const matchedRecordId = typeof body.matched_record_id === 'string' ? body.matched_record_id.trim() : '';
    const choice = typeof body.choice === 'string' ? (body.choice as DedupChoiceId) : null;
    if (!incomingRecordId || !matchedRecordId || !choice || !VALID_DEDUP_CHOICES.has(choice)) {
      throw new ApiError(
        422,
        'invalid_params',
        'incoming_record_id, matched_record_id, and a valid choice (delete_only | update_and_delete | not_duplicate) are required',
      );
    }
    const result = await deps.recordDedupDecision({
      incoming_record_id: incomingRecordId,
      matched_record_id: matchedRecordId,
      choice,
    });
    if (result.action_proposal_id) {
      deps.onActionChanged?.();
    }
    return c.json(result);
  });

  api.post('/guards/mixed-sender/check', async (c) => {
    const body = await parseJsonBody(c);
    const sender = typeof body.sender === 'string' ? body.sender : '';
    const subject = typeof body.subject === 'string' ? body.subject : '';
    const disposition = typeof body.proposed_disposition === 'string'
      ? (body.proposed_disposition as MailDisposition)
      : null;
    const confidence = typeof body.confidence === 'number' ? body.confidence : Number.NaN;

    if (!sender || !disposition || !VALID_DISPOSITIONS.has(disposition) || !Number.isFinite(confidence)) {
      throw new ApiError(
        422,
        'invalid_params',
        'sender, proposed_disposition (keep | archive | bin | spam), and numeric confidence are required',
      );
    }
    const subIntent = typeof body.sub_intent === 'string' && VALID_SUB_INTENTS.has(body.sub_intent as MixedSenderSubIntent)
      ? (body.sub_intent as MixedSenderSubIntent)
      : undefined;
    const attachmentNames = stringArray(body.attachment_names);
    const bodyTrusted = stringArray(body.trusted_senders);
    const trustedSenders = [
      ...(deps.trustedSenders ?? []),
      ...(bodyTrusted ?? []),
    ];

    const result = evaluateMixedSenderGuard({
      sender,
      subject,
      ...(typeof body.body_text === 'string' ? { body_text: body.body_text } : {}),
      ...(attachmentNames ? { attachment_names: attachmentNames } : {}),
      proposed_disposition: disposition,
      confidence,
      ...(subIntent ? { sub_intent: subIntent } : {}),
      ...(trustedSenders.length > 0 ? { trusted_senders: trustedSenders } : {}),
    });
    return c.json(result);
  });

  api.get('/guards/spam-rescue', async (c) => {
    if (!deps.getSpamRescueState) return notBuilt(c);
    return c.json(await deps.getSpamRescueState());
  });

  api.post('/guards/spam-rescue/scan', async (c) => {
    if (!deps.scanSpamRescue) return notBuilt(c);
    await parseJsonBody(c);
    return c.json(await deps.scanSpamRescue());
  });

  // Critical #2: NEVER trust client-supplied spoof_status / rescue_blocked / rescue_recommended.
  // Always resolve the candidate server-side from the latest read-only scan cache.
  api.post('/guards/spam-rescue/propose-unspam', async (c) => {
    if (!deps.proposeUnspam || (!deps.lookupSpamCandidate && !deps.getSpamRescueState)) {
      return notBuilt(c);
    }
    const body = await parseJsonBody(c);
    const rawCandidateObj = body.candidate && typeof body.candidate === 'object' && !Array.isArray(body.candidate)
      ? (body.candidate as Record<string, unknown>)
      : null;
    const candidateId = typeof body.candidate_id === 'string' && body.candidate_id.trim()
      ? body.candidate_id.trim()
      : (typeof rawCandidateObj?.id === 'string' && rawCandidateObj.id.trim()
        ? rawCandidateObj.id.trim()
        : '');

    if (!candidateId) {
      throw new ApiError(422, 'invalid_params', 'candidate_id is required');
    }

    let serverCandidate: SpamRescueCandidate | null = null;
    if (deps.lookupSpamCandidate) {
      serverCandidate = await deps.lookupSpamCandidate(candidateId);
    } else if (deps.getSpamRescueState) {
      const scan = await deps.getSpamRescueState();
      serverCandidate = scan.candidates.find((x) => x.id === candidateId || x.gmail_id === candidateId) ?? null;
    }

    if (!serverCandidate) {
      return c.json(
        {
          code: 'spoofed_sender_blocked',
          message: 'Candidate not found in server Spam Watchdog scan cache; run a read-only scan first',
        },
        422,
      );
    }

    if (
      serverCandidate.spoof_status !== 'verified'
      || serverCandidate.rescue_blocked
      || !serverCandidate.rescue_recommended
    ) {
      return c.json(
        {
          code: 'spoofed_sender_blocked',
          message: serverCandidate.spoof_reason
            ?? 'Only server-verified, rescue-recommended candidates may be proposed for rescue',
        },
        422,
      );
    }

    try {
      const proposal = await deps.proposeUnspam(serverCandidate);
      deps.onActionChanged?.();
      return c.json(proposal);
    } catch (err) {
      if (err instanceof SpoofedSenderBlockedError) {
        return c.json({ code: err.code, message: err.message }, 422);
      }
      throw err;
    }
  });

  api.post('/guards/spam-rescue/:id/approve', async (c) => {
    if (!deps.approveUnspam) return notBuilt(c);
    const body = await parseJsonBody(c);
    if (typeof body.shown_action_hash !== 'string' || !body.shown_action_hash.trim()) {
      throw new ApiError(422, 'invalid_params', 'Approving mail.unspam requires shown_action_hash');
    }
    const approved = await deps.approveUnspam(c.req.param('id'), body.shown_action_hash);
    deps.onActionChanged?.();
    return c.json(approved);
  });

  api.post('/guards/spam-rescue/dismiss', async (c) => {
    if (!deps.dismissSpamCandidate) return notBuilt(c);
    const body = await parseJsonBody(c);
    const candidateId = typeof body.candidate_id === 'string' ? body.candidate_id.trim() : '';
    if (!candidateId) {
      throw new ApiError(422, 'invalid_params', 'candidate_id is required');
    }
    return c.json(await deps.dismissSpamCandidate(candidateId));
  });
}
