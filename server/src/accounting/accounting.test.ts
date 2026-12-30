import { describe, expect, it } from 'vitest';
import type { ActionProposal } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { createMemoryZohoDealStore } from '../zoho/deals.js';
import {
  AccountingConnectorRegistry,
  OdooConnector,
  TallyPrimeConnector,
  ZohoBooksConnector,
  getAccountingConnector,
  listAccountingConnectors,
  type ParsedInvoice,
  type ParsedStatement,
} from './index.js';

const SYNTHETIC_INVOICE: ParsedInvoice = {
  vendor_name: 'Northwind Supplies Pvt Ltd',
  vendor_gstin: '29AAACN0001A1Z5',
  buyer_gstin: '29AABCB0002B1Z9',
  invoice_number: 'INV-2026-0042',
  invoice_date: '2026-05-14',
  currency: 'INR',
  line_items: [
    {
      description: 'Modular Rack Unit',
      quantity: 2,
      unit_price_paise: 500_000,
      discount_paise: 0,
      line_net_paise: 1_000_000,
      tax_rate_bps: 1800,
    },
  ],
  subtotal_paise: 1_000_000,
  cgst_paise: 90_000,
  sgst_paise: 90_000,
  total_tax_paise: 180_000,
  grand_total_paise: 1_180_000,
};

const SYNTHETIC_STATEMENT: ParsedStatement = {
  bank_name: 'Synthetic Metro Bank',
  account_mask: 'XXXX4321',
  currency: 'INR',
  period_start: '2026-05-01',
  period_end: '2026-05-31',
  opening_balance_paise: 5_000_000,
  closing_balance_paise: 4_820_000,
  total_debit_paise: 1_180_000,
  total_credit_paise: 1_000_000,
  row_count: 2,
  rows: [
    {
      date: '2026-05-10',
      description: 'NEFT Client Settlement',
      debit_paise: 0,
      credit_paise: 1_000_000,
      balance_paise: 6_000_000,
    },
    {
      date: '2026-05-14',
      description: 'Northwind Supplies INV-2026-0042',
      debit_paise: 1_180_000,
      credit_paise: 0,
      balance_paise: 4_820_000,
    },
  ],
};

describe('AccountingConnectorRegistry & providers (W2-D2)', () => {
  it('lists zoho_books (ready), odoo (stub), and tally_prime (stub)', () => {
    const list = listAccountingConnectors();
    expect(list.map((c) => [c.provider, c.status])).toEqual([
      ['zoho_books', 'ready'],
      ['odoo', 'stub'],
      ['tally_prime', 'stub'],
    ]);
    expect(getAccountingConnector('zoho_books')).toBeInstanceOf(ZohoBooksConnector);
    expect(getAccountingConnector('odoo')).toBeInstanceOf(OdooConnector);
    expect(getAccountingConnector('tally_prime')).toBeInstanceOf(TallyPrimeConnector);
  });

  it('rejects unknown accounting providers with 422', () => {
    expect(() => getAccountingConnector('quickbooks')).toThrow(ApiError);
  });

  it('rejects floating-point rupee amounts in payload builders', () => {
    const zoho = new ZohoBooksConnector();
    expect(() =>
      zoho.buildBillPayload({
        ...SYNTHETIC_INVOICE,
        grand_total_paise: 11800.5,
      }),
    ).toThrow(ApiError);
  });

  it('Odoo & Tally Prime stubs return 501 not_built on live calls while exposing payload previews', async () => {
    for (const connector of [new OdooConnector(), new TallyPrimeConnector()]) {
      const bill = connector.buildBillPayload(SYNTHETIC_INVOICE, { workspace: 'Company' });
      expect(bill.provider).toBe(connector.provider);
      expect(bill.grand_total_paise).toBe(1_180_000);

      const stmt = connector.buildStatementPayload(SYNTHETIC_STATEMENT, { workspace: 'Company' });
      expect(stmt.provider).toBe(connector.provider);
      expect(stmt.closing_balance_paise).toBe(4_820_000);

      await expect(connector.listAccounts()).rejects.toMatchObject({ status: 501, code: 'not_built' });
      await expect(connector.listContacts()).rejects.toMatchObject({ status: 501, code: 'not_built' });
      await expect(
        connector.submitApprovedAction({
          approved_action_proposal_id: 'prop-1',
          record_id: 'rec-1',
        }),
      ).rejects.toMatchObject({ status: 501, code: 'not_built' });
    }
  });

  it('ZohoBooksConnector enforces §11 approval before filing a deal (zero silent writes)', async () => {
    const store = createMemoryZohoDealStore();
    const proposals: ActionProposal[] = [];
    let settledReceipt: Record<string, unknown> | null = null;

    const fakeRecords = {
      async createActionProposal(
        actionType: ActionProposal['action_type'],
        params: Record<string, unknown>,
        rationale: string,
        aboutRecordId: string | null,
      ): Promise<ActionProposal> {
        const created: ActionProposal = {
          id: `01950000-0000-7000-8000-00000000010${proposals.length + 1}`,
          action_type: actionType,
          params,
          action_hash: 'hash-1',
          state: 'pending',
          origin: 'rule',
          on_behalf_of: null,
          rationale,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          about_record_id: aboutRecordId,
          created_at: new Date().toISOString(),
          decided_at: null,
          outcome: null,
          receipt: null,
          owner_note: null,
        };
        proposals.push(created);
        return created;
      },
      async listActionProposals(): Promise<ActionProposal[]> {
        return proposals;
      },
    };

    const registry = new AccountingConnectorRegistry({
      zohoBooks: {
        store,
        records: fakeRecords,
        settleApprovedAction: async (_id, receipt) => {
          settledReceipt = receipt;
        },
      },
    });
    const zoho = registry.get('zoho_books') as ZohoBooksConnector;

    // Create a synthetic deal and move it to cost_receipt
    const now = new Date('2026-05-14T10:00:00Z');
    const deal = await store.createDeal(
      {
        customer_name: 'Contoso Clinic',
        sale_amount_paise: 1_500_000,
        vendor_cost_paise: 1_000_000,
        gst_fees_paise: 180_000,
        invoice_number: 'INV-2026-0042',
      },
      now,
    );
    const vendorStage = await store.updateDeal(deal.record_id, deal.version_id, {
      stage: 'vendor_purchase',
      margin: deal.margin,
      invoice_number: deal.invoice_number,
      po_number: deal.po_number,
      phone_context_note: deal.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: deal.notes,
      action: 'deal.stage_advanced',
    });
    const costStage = await store.updateDeal(deal.record_id, vendorStage.version_id, {
      stage: 'cost_receipt',
      margin: vendorStage.margin,
      invoice_number: vendorStage.invoice_number,
      po_number: vendorStage.po_number,
      phone_context_note: vendorStage.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: vendorStage.notes,
      action: 'deal.stage_advanced',
    });

    const pendingProp = await zoho.proposeDealFiling({ deal: costStage });
    expect(pendingProp.state).toBe('pending');

    // Missing external_filing_ref MUST fail closed (422)
    await expect(
      zoho.submitApprovedAction({
        approved_action_proposal_id: pendingProp.id,
        record_id: deal.record_id,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'missing_external_filing_ref' });

    // Submitting while pending MUST fail closed (409 not_approved)
    await expect(
      zoho.submitApprovedAction({
        approved_action_proposal_id: pendingProp.id,
        record_id: deal.record_id,
        external_filing_ref: 'ZB-BILL-9001',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'not_approved' });

    // Owner approves the proposal
    pendingProp.state = 'approved';

    const result = await zoho.submitApprovedAction({
      approved_action_proposal_id: pendingProp.id,
      record_id: deal.record_id,
      external_filing_ref: 'ZB-BILL-9001',
    });
    expect(result.status).toBe('filed');
    expect(result.provider).toBe('zoho_books');
    expect(result.receipt.external_filing_ref).toBe('ZB-BILL-9001');
    expect(settledReceipt).toMatchObject({
      provider: 'zoho_books',
      deal_record_id: deal.record_id,
      external_filing_ref: 'ZB-BILL-9001',
      net_margin_paise: 320_000,
    });

    const accounts = await zoho.listAccounts();
    expect(accounts.length).toBeGreaterThan(0);
    const billPreview = zoho.buildBillPayload(SYNTHETIC_INVOICE);
    expect(billPreview.provider_fields.formatted_total_inr).toBe('₹11,800.00');

    // Re-submitting an already-filed deal with a DIFFERENT proposal MUST fail closed (409 invalid_stage)
    await expect(
      zoho.submitApprovedAction({
        approved_action_proposal_id: '01950000-0000-7000-8000-000000009999',
        record_id: deal.record_id,
        external_filing_ref: 'ZB-BILL-9002',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'invalid_stage' });

    // Retryable settlement: if settleApprovedAction fails transiently after updateDeal, retry resumes cleanly
    let settleAttempts = 0;
    const retryConnector = new ZohoBooksConnector({
      store,
      records: fakeRecords,
      settleApprovedAction: async (_id, receipt) => {
        settleAttempts += 1;
        if (settleAttempts === 1) throw new Error('transient_settlement_db_error');
        settledReceipt = receipt;
      },
    });
    const dealRetry = await store.createDeal(
      {
        customer_name: 'Contoso Clinic',
        sale_amount_paise: 1_500_000,
        vendor_cost_paise: 1_000_000,
        gst_fees_paise: 180_000,
        invoice_number: 'INV-2026-0044',
      },
      now,
    );
    const drv = await store.updateDeal(dealRetry.record_id, dealRetry.version_id, {
      stage: 'vendor_purchase',
      margin: dealRetry.margin,
      invoice_number: dealRetry.invoice_number,
      po_number: dealRetry.po_number,
      phone_context_note: dealRetry.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: dealRetry.notes,
      action: 'deal.stage_advanced',
    });
    const drc = await store.updateDeal(dealRetry.record_id, drv.version_id, {
      stage: 'cost_receipt',
      margin: drv.margin,
      invoice_number: drv.invoice_number,
      po_number: drv.po_number,
      phone_context_note: drv.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: drv.notes,
      action: 'deal.stage_advanced',
    });
    const retryProp = await retryConnector.proposeDealFiling({ deal: drc });
    retryProp.state = 'approved';
    await expect(
      retryConnector.submitApprovedAction({
        approved_action_proposal_id: retryProp.id,
        record_id: dealRetry.record_id,
        external_filing_ref: 'ZB-BILL-RETRY-1',
      }),
    ).rejects.toThrow('transient_settlement_db_error');
    const retryOk = await retryConnector.submitApprovedAction({
      approved_action_proposal_id: retryProp.id,
      record_id: dealRetry.record_id,
      external_filing_ref: 'ZB-BILL-RETRY-1',
    });
    expect(retryOk.status).toBe('filed');
    expect(settleAttempts).toBe(2);

    // Expired approved proposal MUST fail closed (409 proposal_expired)
    const deal2 = await store.createDeal(
      {
        customer_name: 'Contoso Clinic',
        sale_amount_paise: 1_500_000,
        vendor_cost_paise: 1_000_000,
        gst_fees_paise: 180_000,
        invoice_number: 'INV-2026-0043',
      },
      now,
    );
    const d2v = await store.updateDeal(deal2.record_id, deal2.version_id, {
      stage: 'vendor_purchase',
      margin: deal2.margin,
      invoice_number: deal2.invoice_number,
      po_number: deal2.po_number,
      phone_context_note: deal2.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: deal2.notes,
      action: 'deal.stage_advanced',
    });
    const d2c = await store.updateDeal(deal2.record_id, d2v.version_id, {
      stage: 'cost_receipt',
      margin: d2v.margin,
      invoice_number: d2v.invoice_number,
      po_number: d2v.po_number,
      phone_context_note: d2v.phone_context_note,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: d2v.notes,
      action: 'deal.stage_advanced',
    });
    const expProp = await zoho.proposeDealFiling({ deal: d2c });
    expProp.state = 'approved';
    expProp.expires_at = new Date(Date.now() - 60_000).toISOString();
    await expect(
      zoho.submitApprovedAction({
        approved_action_proposal_id: expProp.id,
        record_id: deal2.record_id,
        external_filing_ref: 'ZB-BILL-9003',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'proposal_expired' });
  });
});
