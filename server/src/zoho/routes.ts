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

export interface ZohoRouteDeps {
  store?: ZohoDealStore;
  records?: Pick<NamBoxApi, 'createActionProposal' | 'listActionProposals'>;
  approvalVerifier?: ZohoApprovalVerifier;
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
                }
              : null;
          },
        }
      : undefined
  );

  api.get('/zoho/deals', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const offset = rawOffset !== undefined ? Number(rawOffset) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new ApiError(422, 'invalid_params', 'limit must be an integer between 1 and 100');
    }
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw new ApiError(422, 'invalid_params', 'offset must be a non-negative integer');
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
      let completedAt = existing.completed_at;

      if (targetStage === 'approved_zoho_filing') {
        if (
          nextMargin.sale_amount_paise !== existing.margin.sale_amount_paise
          || nextMargin.vendor_cost_paise !== existing.margin.vendor_cost_paise
          || nextMargin.gst_fees_paise !== existing.margin.gst_fees_paise
          || nextInvoice !== existing.invoice_number
          || nextPo !== existing.po_number
        ) {
          throw new ZohoDealError(
            409,
            'approval_mismatch',
            'Cannot alter financial amounts or invoice/PO fields while finalizing approved Zoho filing; create a new proposal',
          );
        }
        approvedProposalId = await assertApprovedZohoProposal({
          dealRecordId: existing.record_id,
          expectedDeal: {
            margin: nextMargin,
            invoice_number: nextInvoice,
            po_number: nextPo,
          },
          proposalId: typeof body.approved_action_proposal_id === 'string'
            ? body.approved_action_proposal_id
            : existing.zoho_filing_proposal_id ?? undefined,
          verifier,
        });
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
        completed_at: completedAt,
        notes: nextNotes,
        action: `zoho.deal_stage.${targetStage}`,
        ...(approvedProposalId ? { auditDetail: { approved_action_proposal_id: approvedProposalId } } : {}),
      });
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
      const existing = await store.getDeal(recordId);
      if (!existing) {
        return c.json({ code: 'not_found', message: 'Deal record not found' }, 404);
      }
      const proposal = await proposeZohoFiling({
        deal: existing,
        records: deps.records,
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
        completed_at: existing.completed_at,
        notes: existing.notes,
        action: 'zoho.deal_propose_filing',
        auditDetail: { action_proposal_id: proposal.id },
      });
      deps.onActionProposalCreated?.();
      deps.onRecordChanged?.(updated.record_id);
      return c.json({ deal: updated, action_proposal: proposal }, 201);
    } catch (err) {
      if (err instanceof ZohoDealError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/zoho/parser/run', async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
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
    const result = await runZohoParserSlot(
      {
        subject,
        body: textBody,
        ...(typeof body.attachment_name === 'string' ? { attachment_name: body.attachment_name } : {}),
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
