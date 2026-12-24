// GB10 (V2-27): HTTP routes mounted under `/api/v1/zoho/*`.
// All deals live in canonical `records` / `record_versions` (`v_lifemap_deals`);
// Zoho filing writes are strictly §11 approval-gated (`zoho.file_deal`).
import type { Context, Hono } from 'hono';
import type { NamBoxApi } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  assertApprovedZohoProposal,
  assertValidStageTransition,
  cleanOptionalText,
  computeDealMargin,
  createMemoryZohoDealStore,
  DEAL_STAGES,
  proposeZohoFiling,
  ZohoDealError,
  type DealStage,
  type ZohoApprovalVerifier,
  type ZohoDealStore,
} from './deals.js';
import {
  runZohoParserSlot,
  type ZohoParserSlotConfig,
} from './parserSlot.js';

export const MAX_ZOHO_PARSER_SUBJECT_CHARS = 1_000;
export const MAX_ZOHO_PARSER_BODY_BYTES = 65_536; // 64 KiB
export const MAX_ZOHO_PARSER_ATTACHMENT_NAME_CHARS = 255;
export const MAX_ZOHO_PARSER_TOTAL_BYTES = 73_728; // 72 KiB

export interface ZohoRouteDeps {
  store?: ZohoDealStore;
  records?: Pick<NamBoxApi, 'createActionProposal' | 'listActionProposals'>;
  approvalVerifier?: ZohoApprovalVerifier;
  /** Settles an approved `zoho.file_deal` action proposal with its confirmed Zoho receipt (Qodo #13, CR #20). */
  settleApprovedAction?: (proposalId: string, receipt: Record<string, unknown>) => Promise<void>;
  parserConfig?: ZohoParserSlotConfig;
  now?: () => Date;
  onRecordChanged?: (recordId: string) => void;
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

export function mountZohoRoutes(api: Hono, deps: ZohoRouteDeps = {}): { store: ZohoDealStore } {
  const store = deps.store ?? createMemoryZohoDealStore();
  const now = deps.now ?? (() => new Date());
  const proposeLocks = new Map<string, Promise<void>>();

  async function withDealProposeLock<T>(dealId: string, fn: () => Promise<T>): Promise<T> {
    const prev = proposeLocks.get(dealId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    proposeLocks.set(dealId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (proposeLocks.get(dealId) === tail) {
        proposeLocks.delete(dealId);
      }
    }
  }

  const verifier: ZohoApprovalVerifier | undefined = deps.approvalVerifier ?? (
    deps.records
      ? {
          async getActionProposal(proposalId: string) {
            const list = await deps.records!.listActionProposals({ include: 'all' });
            const found = list.find((a) => a.id === proposalId);
            return found
              ? {
                  id: found.id,
                  action_type: found.action_type,
                  state: found.state,
                  about_record_id: found.about_record_id,
                  params: found.params,
                  expires_at: found.expires_at,
                }
              : null;
          },
        }
      : undefined
  );

  api.get('/zoho/deals', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw new ApiError(422, 'invalid_params', 'limit must be an integer between 1 and 100');
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new ApiError(422, 'invalid_params', 'limit must be an integer between 1 and 100');
      }
      limit = parsed;
    }
    let offset: number | undefined;
    if (rawOffset !== undefined && rawOffset !== '') {
      if (!/^\d+$/.test(rawOffset)) {
        throw new ApiError(422, 'invalid_params', 'offset must be a non-negative integer up to 1000000');
      }
      const parsed = Number(rawOffset);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000_000) {
        throw new ApiError(422, 'invalid_params', 'offset must be a non-negative integer up to 1000000');
      }
      offset = parsed;
    }
    const page = await store.listDeals({
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
    return c.json({ deals: page.deals, has_more: page.has_more, stages: DEAL_STAGES });
  });

  api.post('/zoho/deals', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    try {
      const created = await store.createDeal(
        {
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          customer_name: typeof body.customer_name === 'string' ? body.customer_name : '',
          sale_amount_paise: body.sale_amount_paise as number,
          ...(body.vendor_cost_paise !== undefined ? { vendor_cost_paise: body.vendor_cost_paise as number } : {}),
          ...(body.gst_fees_paise !== undefined ? { gst_fees_paise: body.gst_fees_paise as number } : {}),
          ...(body.invoice_number !== undefined ? { invoice_number: body.invoice_number as string | null } : {}),
          ...(body.po_number !== undefined ? { po_number: body.po_number as string | null } : {}),
          ...(body.phone_context_note !== undefined ? { phone_context_note: body.phone_context_note as string | null } : {}),
          ...(typeof body.notes === 'string' ? { notes: body.notes } : {}),
          ...(typeof body.workspace === 'string' ? { workspace: body.workspace } : {}),
        },
        now(),
      );
      deps.onRecordChanged?.(created.record_id);
      return c.json(created, 201);
    } catch (err) {
      if (err instanceof ZohoDealError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/zoho/deals/:id/advance', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const recordId = c.req.param('id').trim();
    try {
      const existing = await store.getDeal(recordId);
      if (!existing) {
        return c.json({ code: 'not_found', message: 'Deal record not found' }, 404);
      }
      const targetStage = body.target_stage as DealStage;
      assertValidStageTransition(existing.stage, targetStage);

      const nextMargin = computeDealMargin({
        sale_amount_paise: body.sale_amount_paise !== undefined
          ? (body.sale_amount_paise as number)
          : existing.margin.sale_amount_paise,
        vendor_cost_paise: body.vendor_cost_paise !== undefined
          ? (body.vendor_cost_paise as number)
          : existing.margin.vendor_cost_paise,
        gst_fees_paise: body.gst_fees_paise !== undefined
          ? (body.gst_fees_paise as number)
          : existing.margin.gst_fees_paise,
      });

      const nextInvoice = body.invoice_number !== undefined
        ? cleanOptionalText(body.invoice_number, 80)
        : existing.invoice_number;
      const nextPo = body.po_number !== undefined
        ? cleanOptionalText(body.po_number, 80)
        : existing.po_number;
      const nextPhoneNote = body.phone_context_note !== undefined
        ? cleanOptionalText(body.phone_context_note, 500)
        : existing.phone_context_note;
      const nextNotes = body.notes !== undefined
        ? (cleanOptionalText(body.notes, 4_000) ?? '')
        : existing.notes;

      let approvedProposalId = existing.zoho_filing_proposal_id;
      let filingState = existing.zoho_filing_state;
      let filingReceipt = existing.zoho_filing_receipt;
      let completedAt = existing.completed_at;

      if (targetStage === 'approved_zoho_filing') {
        if (
          nextMargin.sale_amount_paise !== existing.margin.sale_amount_paise
          || nextMargin.vendor_cost_paise !== existing.margin.vendor_cost_paise
          || nextMargin.gst_fees_paise !== existing.margin.gst_fees_paise
          || nextInvoice !== existing.invoice_number
          || nextPo !== existing.po_number
          || nextPhoneNote !== existing.phone_context_note
        ) {
          throw new ZohoDealError(
            409,
            'approval_mismatch',
            'Cannot alter financial amounts, invoice/PO, or phone context while finalizing approved Zoho filing; create a new proposal',
          );
        }
        const requestedProposalId = typeof body.approved_action_proposal_id === 'string'
          ? body.approved_action_proposal_id.trim()
          : '';
        if (
          existing.zoho_filing_proposal_id
          && requestedProposalId
          && requestedProposalId.toLowerCase() !== existing.zoho_filing_proposal_id.toLowerCase()
        ) {
          throw new ZohoDealError(
            409,
            'approval_mismatch',
            'Provided action proposal ID does not match this deal\'s linked filing proposal',
          );
        }
        approvedProposalId = await assertApprovedZohoProposal({
          dealRecordId: existing.record_id,
          expectedDeal: {
            title: existing.title,
            customer_name: existing.customer_name,
            margin: nextMargin,
            invoice_number: nextInvoice,
            po_number: nextPo,
            phone_context_note: nextPhoneNote,
          },
          proposalId: requestedProposalId || existing.zoho_filing_proposal_id || undefined,
          verifier,
        });

        // Qodo #01 / CR #28: Never claim 'approved_filed' without an actual external Zoho filing receipt/ref.
        const confirmedFilingRef = cleanOptionalText(body.zoho_filing_ref, 120);
        if (!confirmedFilingRef) {
          throw new ZohoDealError(
            422,
            'filing_receipt_required',
            'Provide zoho_filing_ref (confirmed external Zoho filing receipt/ID) to mark the deal filed; approval alone does not write to Zoho',
          );
        }

        filingReceipt = confirmedFilingRef;
        filingState = 'approved_filed';
        completedAt = now().toISOString();
      }

      const updated = await store.updateDeal(existing.record_id, existing.version_id, {
        stage: targetStage,
        margin: nextMargin,
        invoice_number: nextInvoice,
        po_number: nextPo,
        phone_context_note: nextPhoneNote,
        zoho_filing_proposal_id: approvedProposalId,
        zoho_filing_state: filingState,
        zoho_filing_receipt: filingReceipt,
        completed_at: completedAt,
        notes: nextNotes,
        action: `zoho.deal_stage_${targetStage}`,
        ...(approvedProposalId
          ? {
              auditDetail: {
                approved_action_proposal_id: approvedProposalId,
                ...(filingReceipt ? { zoho_filing_ref: filingReceipt } : {}),
              },
            }
          : {}),
      });

      // Qodo #13 / CR #20: Settle the approved action proposal with the real Zoho receipt and trigger waiting actions.
      if (targetStage === 'approved_zoho_filing' && approvedProposalId && filingReceipt) {
        await deps.settleApprovedAction?.(approvedProposalId, {
          provider: 'zoho',
          filing_ref: filingReceipt,
          deal_record_id: existing.record_id,
          at: completedAt,
        });
        deps.onActionProposalCreated?.();
      }

      deps.onRecordChanged?.(updated.record_id);
      return c.json(updated);
    } catch (err) {
      if (err instanceof ZohoDealError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/zoho/deals/:id/propose-filing', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const recordId = c.req.param('id').trim();
    try {
      if (!deps.records) {
        return c.json({ code: 'not_built', message: 'Action proposals service is not wired' }, 501);
      }
      return await withDealProposeLock(recordId, async () => {
        const existing = await store.getDeal(recordId);
        if (!existing) {
          return c.json({ code: 'not_found', message: 'Deal record not found' }, 404);
        }
        // Guard against duplicate LIVE pending filing proposals or overwriting an already-approved proposal,
        // while allowing re-proposal after a prior proposal was refused or expired.
        if (existing.zoho_filing_state === 'pending_approval' && existing.zoho_filing_proposal_id) {
          const prior = verifier ? await verifier.getActionProposal(existing.zoho_filing_proposal_id) : null;
          if (prior?.state === 'approved') {
            return c.json(
              {
                code: 'already_approved',
                message: 'An approved Zoho filing proposal already exists for this deal',
                action_proposal_id: existing.zoho_filing_proposal_id,
              },
              409,
            );
          }
          const stillLivePending = !verifier
            || (prior?.state === 'pending' && Date.parse(prior.expires_at) > now().getTime());
          if (stillLivePending) {
            return c.json(
              {
                code: 'already_proposed',
                message: 'A pending Zoho filing proposal already exists for this deal',
                action_proposal_id: existing.zoho_filing_proposal_id,
              },
              409,
            );
          }
        }
        const proposal = await proposeZohoFiling({
          deal: existing,
          records: deps.records!,
          ...(c.req.header('idempotency-key') ? { idempotencyKey: c.req.header('idempotency-key')! } : {}),
        });
        const updated = await store.updateDeal(existing.record_id, existing.version_id, {
          stage: existing.stage,
          margin: existing.margin,
          invoice_number: existing.invoice_number,
          po_number: existing.po_number,
          phone_context_note: existing.phone_context_note,
          zoho_filing_proposal_id: proposal.id,
          zoho_filing_state: 'pending_approval',
          zoho_filing_receipt: existing.zoho_filing_receipt,
          completed_at: existing.completed_at,
          notes: existing.notes,
          action: 'zoho.deal_propose_filing',
          auditDetail: { action_proposal_id: proposal.id },
        });
        deps.onActionProposalCreated?.();
        deps.onRecordChanged?.(updated.record_id);
        return c.json({ deal: updated, action_proposal: proposal }, 201);
      });
    } catch (err) {
      if (err instanceof ZohoDealError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/zoho/parser/run', async (c) => {
    // Qodo #08: Cap total raw JSON payload size before parsing.
    const declaredLen = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declaredLen) && declaredLen > MAX_ZOHO_PARSER_TOTAL_BYTES) {
      return c.json({ code: 'payload_too_large', message: 'Parser payload exceeds the 72 KiB limit' }, 413);
    }
    const rawText = await c.req.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_ZOHO_PARSER_TOTAL_BYTES) {
      return c.json({ code: 'payload_too_large', message: 'Parser payload exceeds the 72 KiB limit' }, 413);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
    }
    const body = raw as Record<string, unknown>;
    const subject = typeof body.subject === 'string' ? body.subject : '';
    const textBody = typeof body.body === 'string' ? body.body : '';
    if (!subject.trim() && !textBody.trim()) {
      throw new ApiError(422, 'invalid_params', 'At least one of subject or body is required');
    }
    if (subject.length > MAX_ZOHO_PARSER_SUBJECT_CHARS) {
      throw new ApiError(422, 'invalid_params', `subject must be ${MAX_ZOHO_PARSER_SUBJECT_CHARS} characters or fewer`);
    }
    if (Buffer.byteLength(textBody, 'utf8') > MAX_ZOHO_PARSER_BODY_BYTES) {
      throw new ApiError(422, 'invalid_params', 'body must be 64 KiB or smaller');
    }
    let attachmentName: string | undefined;
    if (body.attachment_name !== undefined && body.attachment_name !== null && body.attachment_name !== '') {
      if (typeof body.attachment_name !== 'string' || body.attachment_name.length > MAX_ZOHO_PARSER_ATTACHMENT_NAME_CHARS) {
        throw new ApiError(
          422,
          'invalid_params',
          `attachment_name must be a string of ${MAX_ZOHO_PARSER_ATTACHMENT_NAME_CHARS} characters or fewer`,
        );
      }
      attachmentName = body.attachment_name;
    }
    const result = await runZohoParserSlot(
      {
        subject,
        body: textBody,
        ...(attachmentName ? { attachment_name: attachmentName } : {}),
      },
      deps.parserConfig,
    );
    if (!result.ok) {
      const status = result.code === 'parser_not_configured' ? 503 : 502;
      return c.json(result, status);
    }
    return c.json(result);
  });

  return { store };
}
