// GB10 (V2-27): Tests for Zoho 4-stage canonical deal tracker, exact integer-paise margin math,
// missing-invoice phone-context prompt, §11 approval-gated filing, and fail-closed Python worker slot.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ActionProposal, ActionType, ProposalState } from '../../../web/src/api/contract.js';
import { createApp } from '../app.js';
import {
  computeDealMargin,
  createMemoryZohoDealStore,
  evaluatePhoneContextPrompt,
  formatPaiseAsInr,
  runZohoParserSlot,
  ZohoDealError,
  type ZohoApprovalVerifier,
} from './index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const STUB_PARSER_PATH = resolve(THIS_DIR, '../../../zoho-worker/stub_parser.py');

describe('GB10 Zoho 4-Stage Deal Tracker & Parser Worker Slot', () => {
  it('computes exact integer-paise margin math and rejects fractional/negative inputs', () => {
    const positive = computeDealMargin({
      sale_amount_paise: 1_250_000, // ₹12,500.00
      vendor_cost_paise: 900_000,   // ₹9,000.00
      gst_fees_paise: 63_000,       // ₹630.00
    });
    expect(positive.net_margin_paise).toBe(287_000);
    expect(positive.margin_percent_bps).toBe(2296); // 22.96%
    expect(positive.formatted_margin_inr).toBe('₹2,870.00');

    const negative = computeDealMargin({
      sale_amount_paise: 500_000,
      vendor_cost_paise: 520_000,
      gst_fees_paise: 5_000,
    });
    expect(negative.net_margin_paise).toBe(-25_000);
    expect(negative.formatted_margin_inr).toBe('-₹250.00');
    expect(formatPaiseAsInr(0)).toBe('₹0.00');

    expect(() =>
      computeDealMargin({ sale_amount_paise: 125.5, vendor_cost_paise: 100 }),
    ).toThrow(ZohoDealError);
    expect(() =>
      computeDealMargin({ sale_amount_paise: 100_000, vendor_cost_paise: -1 }),
    ).toThrow(ZohoDealError);
  });

  it('flags missing-invoice phone-context prompt whenever both invoice_number and po_number are absent', () => {
    const missing = evaluatePhoneContextPrompt({ invoice_number: null, po_number: null });
    expect(missing.needs_phone_context).toBe(true);
    expect(missing.phone_context_prompt).toContain('Invoice or PO number is missing');

    const withInvoice = evaluatePhoneContextPrompt({ invoice_number: 'INV-4471', po_number: null });
    expect(withInvoice.needs_phone_context).toBe(false);
    expect(withInvoice.phone_context_prompt).toBeNull();

    const withPo = evaluatePhoneContextPrompt({ invoice_number: null, po_number: 'PO-991' });
    expect(withPo.needs_phone_context).toBe(false);
    expect(withPo.phone_context_prompt).toBeNull();
  });

  it('enforces 4-stage canonical transitions and strictly §11 approval-gated Zoho filing', async () => {
    const fixedNow = new Date('2026-12-23T16:00:00.000Z');
    const store = createMemoryZohoDealStore();
    const proposals = new Map<string, ActionProposal>();

    const fakeRecords = {
      async createActionProposal(
        actionType: ActionType,
        params: Record<string, unknown>,
        rationale: string,
        aboutRecordId: string | null,
      ): Promise<ActionProposal> {
        const id = `01950000-0000-7000-8000-00000000010${proposals.size + 1}`;
        const prop: ActionProposal = {
          id,
          action_type: actionType,
          params,
          action_hash: 'a'.repeat(64),
          state: 'pending',
          origin: 'owner',
          on_behalf_of: null,
          rationale,
          expires_at: '2026-12-30T16:00:00.000Z',
          about_record_id: aboutRecordId,
          created_at: fixedNow.toISOString(),
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
        };
        proposals.set(id, prop);
        return prop;
      },
      async listActionProposals() {
        return [...proposals.values()];
      },
    };

    const verifier: ZohoApprovalVerifier = {
      async getActionProposal(proposalId) {
        const p = proposals.get(proposalId);
        return p
          ? {
              id: p.id,
              action_type: p.action_type,
              state: p.state,
              about_record_id: p.about_record_id,
              params: p.params,
              expires_at: p.expires_at,
            }
          : null;
      },
    };

    const app = createApp({
      zoho: {
        store,
        records: fakeRecords as never,
        approvalVerifier: verifier,
        now: () => fixedNow,
      },
    });

    const headers = {
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    };

    // Stage 1: payment_received (missing invoice -> needs_phone_context = true)
    const createRes = await app.request('/api/v1/zoho/deals', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        customer_name: 'Apex Diagnostics',
        sale_amount_paise: 1_500_000,
        notes: 'Advance payment received via NEFT Ref 4471',
      }),
    });
    expect(createRes.status).toBe(201);
    const deal = (await createRes.json()) as {
      record_id: string;
      stage: string;
      needs_phone_context: boolean;
      kind: string;
      record_kind: string;
    };
    expect(deal.kind).toBe('deal');
    expect(deal.record_kind).toBe('deal');
    expect(deal.stage).toBe('payment_received');
    expect(deal.needs_phone_context).toBe(true);

    // Skipping directly from payment_received -> cost_receipt is rejected (422)
    const skipRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'cost_receipt' }),
    });
    expect(skipRes.status).toBe(422);

    // Stage 2: vendor_purchase
    const s2 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'vendor_purchase',
        vendor_cost_paise: 1_100_000,
      }),
    });
    expect(s2.status).toBe(200);
    expect(((await s2.json()) as { stage: string }).stage).toBe('vendor_purchase');

    // Stage 3: cost_receipt (still missing invoice -> propose-filing must prompt for phone context!)
    const s3 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'cost_receipt',
        gst_fees_paise: 72_000,
      }),
    });
    expect(s3.status).toBe(200);
    const s3Body = (await s3.json()) as { margin: { net_margin_paise: number }; needs_phone_context: boolean };
    expect(s3Body.margin.net_margin_paise).toBe(328_000);
    expect(s3Body.needs_phone_context).toBe(true);

    // Proposing filing without invoice/PO or phone context note fails closed (422 needs_phone_context)
    const blockedProp = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(blockedProp.status).toBe(422);

    // Trying to jump to approved_zoho_filing without an approved proposal fails closed (409 not_approved)
    const unapprovedJump = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'approved_zoho_filing' }),
    });
    expect(unapprovedJump.status).toBe(409);

    // Create a second deal with invoice_number -> full 4-stage approval-gated flow succeeds
    const d2Res = await app.request('/api/v1/zoho/deals', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        customer_name: 'Coastal Utility',
        sale_amount_paise: 2_000_000,
        invoice_number: 'INV-4471',
      }),
    });
    const d2 = (await d2Res.json()) as { record_id: string };
    await app.request(`/api/v1/zoho/deals/${d2.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'vendor_purchase', vendor_cost_paise: 1_450_000 }),
    });
    await app.request(`/api/v1/zoho/deals/${d2.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'cost_receipt', gst_fees_paise: 90_000 }),
    });

    // Propose Zoho filing -> creates pending §11 zoho.file_deal proposal
    const propRes = await app.request(`/api/v1/zoho/deals/${d2.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(propRes.status).toBe(201);
    const { action_proposal } = (await propRes.json()) as { action_proposal: ActionProposal };
    expect(action_proposal.action_type).toBe('zoho.file_deal');
    expect(action_proposal.state).toBe('pending');

    // While proposal is still pending -> advancing to approved_zoho_filing MUST fail (409)
    const whilePending = await app.request(`/api/v1/zoho/deals/${d2.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
      }),
    });
    expect(whilePending.status).toBe(409);

    // Owner approves the §11 proposal -> advancing WITHOUT zoho_filing_ref fails closed (422 filing_receipt_required)
    proposals.set(action_proposal.id, { ...action_proposal, state: 'approved' as ProposalState });
    const missingReceipt = await app.request(`/api/v1/zoho/deals/${d2.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
      }),
    });
    expect(missingReceipt.status).toBe(422);

    // Advancing WITH confirmed external Zoho filing receipt succeeds!
    const s4 = await app.request(`/api/v1/zoho/deals/${d2.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        zoho_filing_ref: 'ZOHO-INV-2026-4471',
      }),
    });
    expect(s4.status).toBe(200);
    const finalDeal = (await s4.json()) as {
      stage: string;
      zoho_filing_state: string;
      zoho_filing_receipt: string | null;
      completed_at: string | null;
      margin: { net_margin_paise: number };
    };
    expect(finalDeal.stage).toBe('approved_zoho_filing');
    expect(finalDeal.zoho_filing_state).toBe('approved_filed');
    expect(finalDeal.zoho_filing_receipt).toBe('ZOHO-INV-2026-4471');
    expect(finalDeal.completed_at).toBe(fixedNow.toISOString());
    expect(finalDeal.margin.net_margin_paise).toBe(460_000);
  });

  it('fails closed when Zoho parser worker is unconfigured and executes synthetic stub parser cleanly when configured', async () => {
    // Unconfigured -> fails closed without spawning anything
    const unconfigured = await runZohoParserSlot({
      subject: 'Payment received',
      body: 'Customer: Apex Diagnostics',
    });
    expect(unconfigured.ok).toBe(false);
    expect(unconfigured.configured).toBe(false);
    if (!unconfigured.ok) {
      expect(unconfigured.code).toBe('parser_not_configured');
    }

    // Shell metacharacters in command -> rejected cleanly
    const unsafe = await runZohoParserSlot(
      { subject: 'Test', body: 'Body' },
      { parserCmd: 'python3; rm -rf /' },
    );
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) {
      expect(unsafe.code).toBe('parser_invalid_config');
    }

    // Configured with synthetic stub_parser.py -> extracts structured paise hints
    const parsed = await runZohoParserSlot(
      {
        subject: 'Payment received for Order 4471',
        body: 'Customer: Apex Diagnostics\nInvoice: INV-4471\nPO: PO-991\nSale: ₹12,500.50\nVendor cost: ₹9,000.00',
      },
      { parserCmd: STUB_PARSER_PATH },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.deal_hint.customer_name).toBe('Apex Diagnostics');
      expect(parsed.deal_hint.invoice_number).toBe('INV-4471');
      expect(parsed.deal_hint.po_number).toBe('PO-991');
      expect(parsed.deal_hint.sale_amount_paise).toBe(1_250_050);
      expect(parsed.deal_hint.vendor_cost_paise).toBe(900_000);
      expect(parsed.deal_hint.stage_hint).toBe('payment_received');
    }

    // HTTP route returns 503 when unconfigured
    const app = createApp({ zoho: {} });
    const res = await app.request('/api/v1/zoho/parser/run', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Order 4471', body: 'Customer: Apex Diagnostics' }),
    });
    expect(res.status).toBe(503);

    // Oversized subject (>1000 chars) or body (>64 KiB) returns 422
    const bigSubj = await app.request('/api/v1/zoho/parser/run', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'x'.repeat(1_001), body: 'ok' }),
    });
    expect(bigSubj.status).toBe(422);

    const bigBody = await app.request('/api/v1/zoho/parser/run', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'ok', body: 'b'.repeat(65_537) }),
    });
    expect(bigBody.status).toBe(422);
  });

  it('handles immediate-exit parser worker with 256 KiB stdin without EPIPE crash', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const tmpDir = mkdtempSync(join(tmpdir(), 'nambox-epipe-test-'));
    const immediateExitScript = join(tmpDir, 'exit_now.py');
    writeFileSync(immediateExitScript, 'import sys\nsys.exit(1)\n');
    try {
      const result = await runZohoParserSlot(
        { subject: 'Large payload', body: 'x'.repeat(256 * 1024) },
        { parserCmd: immediateExitScript },
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('parser_exec_failed');
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks Zoho filing bypass, post-approval tampering, invalid checkActionParams, preserves workspace, validates /advance text, and paginates listDeals', async () => {
    const { checkActionParams } = await import('../../../web/src/api/core/actions.js');

    // checkActionParams rejects non-UUID deal_record_id and mismatched net_margin_paise
    expect(() =>
      checkActionParams('zoho.file_deal', {
        deal_record_id: 'not-a-uuid',
        customer_name: 'Apex Diagnostics',
        sale_amount_paise: 1_000_000,
        vendor_cost_paise: 700_000,
        gst_fees_paise: 50_000,
        net_margin_paise: 250_000,
        currency: 'INR',
      }),
    ).toThrow();

    expect(() =>
      checkActionParams('zoho.file_deal', {
        deal_record_id: '01950000-0000-7000-8000-000000000447',
        customer_name: 'Apex Diagnostics',
        sale_amount_paise: 1_000_000,
        vendor_cost_paise: 700_000,
        gst_fees_paise: 50_000,
        net_margin_paise: 999_999,
        currency: 'INR',
      }),
    ).toThrow(/net_margin_paise/);

    const fixedNow = new Date('2026-12-23T18:00:00.000Z');
    const store = createMemoryZohoDealStore();
    const proposals = new Map<string, ActionProposal>();
    const fakeRecords = {
      async createActionProposal(
        actionType: ActionType,
        params: Record<string, unknown>,
        rationale: string,
        aboutRecordId: string | null,
      ): Promise<ActionProposal> {
        const id = `01950000-0000-7000-8000-00000000020${proposals.size + 1}`;
        const prop: ActionProposal = {
          id,
          action_type: actionType,
          params,
          action_hash: 'b'.repeat(64),
          state: 'pending',
          origin: 'owner',
          on_behalf_of: null,
          rationale,
          expires_at: '2026-12-30T18:00:00.000Z',
          about_record_id: aboutRecordId,
          created_at: fixedNow.toISOString(),
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
        };
        proposals.set(id, prop);
        return prop;
      },
      async listActionProposals() {
        return [...proposals.values()];
      },
    };
    const verifier: ZohoApprovalVerifier = {
      async getActionProposal(proposalId) {
        const p = proposals.get(proposalId);
        return p
          ? {
              id: p.id,
              action_type: p.action_type,
              state: p.state,
              about_record_id: p.about_record_id,
              params: p.params,
              expires_at: p.expires_at,
            }
          : null;
      },
    };

    const settledReceipts: Array<{ id: string; receipt: Record<string, unknown> }> = [];
    const app = createApp({
      zoho: {
        store,
        records: fakeRecords as never,
        approvalVerifier: verifier,
        settleApprovedAction: async (id, receipt) => {
          settledReceipts.push({ id, receipt });
        },
        now: () => fixedNow,
      },
    });
    const headers = { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };

    // CR #21: generic POST /api/v1/actions rejects zoho.file_deal with 422
    const genericZoho = await app.request('/api/v1/actions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action_type: 'zoho.file_deal',
        params: {
          deal_record_id: '01950000-0000-7000-8000-000000000447',
          customer_name: 'Apex Diagnostics',
          sale_amount_paise: 1_000_000,
          vendor_cost_paise: 700_000,
          gst_fees_paise: 50_000,
          net_margin_paise: 250_000,
          currency: 'INR',
        },
        rationale: 'bypass attempt',
        about_record_id: null,
      }),
    });
    expect(genericZoho.status).toBe(422);

    // Qodo #08: oversized attachment_name (>255 chars) rejected with 422
    const bigAttach = await app.request('/api/v1/zoho/parser/run', {
      method: 'POST',
      headers,
      body: JSON.stringify({ subject: 'ok', body: 'ok', attachment_name: 'a'.repeat(256) }),
    });
    expect(bigAttach.status).toBe(422);

    // Create deal in custom workspace 'Clinic'
    const c1 = await app.request('/api/v1/zoho/deals', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        customer_name: 'Clinic Partner',
        workspace: 'Clinic',
        sale_amount_paise: 1_000_000,
        invoice_number: 'INV-7001',
      }),
    });
    const deal = (await c1.json()) as { record_id: string; workspace: string };
    expect(deal.workspace).toBe('Clinic');

    // CR #23: Simulate canonical edit adding a custom tag & second workspace
    store.patchRawFields(deal.record_id, {
      workspaces: ['Clinic', 'Company'],
      tags: ['deal', 'zoho', 'stage:payment_received', 'priority-vip'],
      custom_note: 'keep-me',
    });

    // Invalid / oversized text fields on /advance return 422
    const badText = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'vendor_purchase', invoice_number: 'I'.repeat(81) }),
    });
    expect(badText.status).toBe(422);

    const nonStringNotes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'vendor_purchase', notes: 12345 }),
    });
    expect(nonStringNotes.status).toBe(422);

    // Advance to vendor_purchase & cost_receipt -> workspace, extra workspace, custom tags & custom_note preserved!
    const s2 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'vendor_purchase', vendor_cost_paise: 700_000 }),
    });
    expect(((await s2.json()) as { workspace: string }).workspace).toBe('Clinic');
    const rawAfterS2 = store.getRawFields(deal.record_id);
    expect(rawAfterS2?.custom_note).toBe('keep-me');
    expect(rawAfterS2?.workspaces).toEqual(['Clinic', 'Company']);
    expect(rawAfterS2?.tags).toContain('priority-vip');

    const s3 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target_stage: 'cost_receipt', gst_fees_paise: 50_000 }),
    });
    expect(((await s3.json()) as { workspace: string }).workspace).toBe('Clinic');

    // Propose & guard against duplicate LIVE pending proposal (Qodo #03), while allowing re-proposal after refusal or expiry
    // Concurrent duplicate propose-filing requests are serialized per deal (one 201, one 409 already_proposed)
    const [propResA, propResB] = await Promise.all([
      app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
        method: 'POST',
        headers,
        body: '{}',
      }),
      app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
        method: 'POST',
        headers,
        body: '{}',
      }),
    ]);
    const statuses = [propResA.status, propResB.status].sort();
    expect(statuses).toEqual([201, 409]);
    const winnerRes = propResA.status === 201 ? propResA : propResB;
    const { action_proposal: firstProposal } = (await winnerRes.json()) as { action_proposal: ActionProposal };

    // Immediate duplicate while pending & unexpired -> 409 already_proposed
    const dupPropRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(dupPropRes.status).toBe(409);

    // Refused prior proposal -> 201 with a fresh proposal ID
    proposals.set(firstProposal.id, { ...firstProposal, state: 'refused' });
    const afterRefusalRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(afterRefusalRes.status).toBe(201);
    const { action_proposal: secondProposal } = (await afterRefusalRes.json()) as { action_proposal: ActionProposal };
    expect(secondProposal.id).not.toBe(firstProposal.id);

    // Expired prior pending proposal -> 201 with a fresh proposal ID
    proposals.set(secondProposal.id, { ...secondProposal, expires_at: '2026-12-23T17:00:00.000Z' });
    const afterExpiryRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(afterExpiryRes.status).toBe(201);
    const { action_proposal } = (await afterExpiryRes.json()) as { action_proposal: ActionProposal };
    expect(action_proposal.id).not.toBe(secondProposal.id);

    // Approved prior proposal -> 409 already_approved (never overwrite an already-approved proposal)
    proposals.set(action_proposal.id, { ...action_proposal, state: 'approved', about_record_id: deal.record_id });
    const afterApprovedRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(afterApprovedRes.status).toBe(409);
    expect(((await afterApprovedRes.json()) as { code: string }).code).toBe('already_approved');

    // Mismatched approved_action_proposal_id on /advance -> 409 approval_mismatch
    proposals.set(secondProposal.id, { ...secondProposal, state: 'approved', about_record_id: deal.record_id });
    const mismatchedPropRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: secondProposal.id,
        zoho_filing_ref: 'ZOHO-REF-1',
      }),
    });
    expect(mismatchedPropRes.status).toBe(409);
    expect(((await mismatchedPropRes.json()) as { code: string }).code).toBe('approval_mismatch');

    // 1. Approved proposal with about_record_id: null MUST fail closed (409)
    proposals.set(action_proposal.id, { ...action_proposal, state: 'approved', about_record_id: null });
    const nullAbout = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        zoho_filing_ref: 'ZOHO-REF-1',
      }),
    });
    expect(nullAbout.status).toBe(409);

    // 2. Approved proposal with mismatched customer_name or sale_amount_paise MUST fail closed (409, CR #26)
    proposals.set(action_proposal.id, {
      ...action_proposal,
      state: 'approved',
      about_record_id: deal.record_id,
      params: { ...action_proposal.params, customer_name: 'Different Customer' },
    });
    const divergedCust = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        zoho_filing_ref: 'ZOHO-REF-1',
      }),
    });
    expect(divergedCust.status).toBe(409);

    // 3. Valid approved proposal, but attacker tries to tamper with sale_amount_paise or phone_context_note -> 409! (Qodo #02)
    proposals.set(action_proposal.id, { ...action_proposal, state: 'approved', about_record_id: deal.record_id });
    const tamperAmount = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        sale_amount_paise: 2_500_000,
        zoho_filing_ref: 'ZOHO-REF-1',
      }),
    });
    expect(tamperAmount.status).toBe(409);

    const tamperPhoneNote = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        phone_context_note: 'Injected unapproved phone context',
        zoho_filing_ref: 'ZOHO-REF-1',
      }),
    });
    expect(tamperPhoneNote.status).toBe(409);

    // 4. Clean advance with zoho_filing_ref succeeds, preserves workspace 'Clinic', and settles approved action (Qodo #13, CR #20)!
    const cleanFinal = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: action_proposal.id,
        zoho_filing_ref: 'ZOHO-INV-7001',
      }),
    });
    expect(cleanFinal.status).toBe(200);
    expect(((await cleanFinal.json()) as { workspace: string }).workspace).toBe('Clinic');
    expect(settledReceipts).toHaveLength(1);
    expect(settledReceipts[0]!.id).toBe(action_proposal.id);
    expect(settledReceipts[0]!.receipt.filing_ref).toBe('ZOHO-INV-7001');

    // Pagination check on GET /api/v1/zoho/deals
    await app.request('/api/v1/zoho/deals', {
      method: 'POST',
      headers,
      body: JSON.stringify({ customer_name: 'Second Customer', sale_amount_paise: 500_000 }),
    });
    const page1 = (await (await app.request('/api/v1/zoho/deals?limit=1&offset=0')).json()) as {
      deals: unknown[];
      has_more: boolean;
    };
    expect(page1.deals).toHaveLength(1);
    expect(page1.has_more).toBe(true);

    const page2 = (await (await app.request('/api/v1/zoho/deals?limit=1&offset=1')).json()) as {
      deals: unknown[];
      has_more: boolean;
    };
    expect(page2.deals).toHaveLength(1);
    expect(page2.has_more).toBe(false);
  });
});
