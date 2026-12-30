import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  financeParserConfigFromEnv,
  runFinanceParserSlot,
  runZohoParserSlot,
} from './parserSlot.js';

const FINANCE_STUB = resolve(import.meta.dirname, '../../../finance-worker/stub_parser.py');
const ZOHO_STUB = resolve(import.meta.dirname, '../../../zoho-worker/stub_parser.py');

describe('finance/parserSlot.ts (JSON v2 + v1 backward compatibility)', () => {
  it('keeps v1 runZohoParserSlot backward-compatible with zoho-worker and finance-worker', async () => {
    const res1 = await runZohoParserSlot(
      {
        subject: 'Vendor Invoice INV-2026-0099',
        body: 'Customer: Contoso Clinic\nSale ₹15,000.00\nCost ₹10,000.00\nCost receipt attached.',
      },
      { parserCmd: ZOHO_STUB },
    );
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.deal_hint.customer_name).toBe('Contoso Clinic');
      expect(res1.deal_hint.sale_amount_paise).toBe(1_500_000);
      expect(res1.deal_hint.vendor_cost_paise).toBe(1_000_000);
    }

    const res2 = await runZohoParserSlot(
      {
        subject: 'Vendor Invoice INV-2026-0099',
        body: 'Customer: Contoso Clinic\nSale ₹15,000.00\nCost ₹10,000.00',
      },
      { parserCmd: FINANCE_STUB },
    );
    expect(res2.ok).toBe(true);
  });

  it('parses synthetic invoice via JSON v2 contract with exact integer paise', async () => {
    const result = await runFinanceParserSlot(
      {
        subject: 'Tax Invoice INV-2026-0042',
        body: 'Attached invoice PDF.',
        attachment_name: 'northwind-0042.pdf',
        pdf_pages_text: [
          [
            'TAX INVOICE',
            'Vendor: Northwind Supplies Pvt Ltd',
            'Vendor GSTIN: 29AAACN0001A1Z5',
            'Buyer GSTIN: 29AABCB0002B1Z9',
            'Invoice No: INV-2026-0042',
            'Invoice Date: 2026-05-14',
            'ITEM | Modular Rack Unit | 2 | 5000.00 | 0.00 | 10000.00',
            'Subtotal: 10000.00',
            'Total Tax: 1800.00',
            'Grand Total: 11800.00',
          ].join('\n'),
        ],
      },
      { parserCmd: FINANCE_STUB },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc_type).toBe('invoice');
      expect(result.reconciliation.passed).toBe(true);
      expect(result.invoice_hint?.vendor_name).toBe('Northwind Supplies Pvt Ltd');
      expect(result.invoice_hint?.vendor_gstin).toBe('29AAACN0001A1Z5');
      expect(result.invoice_hint?.buyer_gstin).toBe('29AABCB0002B1Z9');
      expect(result.invoice_hint?.subtotal_paise).toBe(1_000_000);
      expect(result.invoice_hint?.total_tax_paise).toBe(180_000);
      expect(result.invoice_hint?.grand_total_paise).toBe(1_180_000);
      expect(result.invoice_hint?.line_items).toHaveLength(1);
    }
  });

  it('parses synthetic bank statement via JSON v2 contract with exact integer paise', async () => {
    const result = await runFinanceParserSlot(
      {
        subject: 'Monthly Bank Statement May 2026',
        body: 'Attached statement.',
        attachment_name: 'statement-may.pdf',
        pdf_pages_text: [
          [
            'Bank: Synthetic Metro Bank',
            'Account: XXXX4321',
            'Period: 2026-05-01 to 2026-05-31',
            'Opening Balance: 50000.00',
            'TXN | 2026-05-10 | NEFT Client Settlement | 0.00 | 10000.00 | 60000.00',
            'TXN | 2026-05-14 | Northwind Supplies | 11800.00 | 0.00 | 48200.00',
            'Closing Balance: 48200.00',
          ].join('\n'),
        ],
      },
      { parserCmd: FINANCE_STUB },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc_type).toBe('bank_statement');
      expect(result.reconciliation.passed).toBe(true);
      expect(result.statement_hint?.bank_name).toBe('Synthetic Metro Bank');
      expect(result.statement_hint?.account_mask).toBe('XXXX4321');
      expect(result.statement_hint?.opening_balance_paise).toBe(5_000_000);
      expect(result.statement_hint?.closing_balance_paise).toBe(4_820_000);
      expect(result.statement_hint?.row_count).toBe(2);
    }
  });

  it('returns doc_type unknown for unrelated text and fails closed on invalid config', async () => {
    const unknown = await runFinanceParserSlot(
      { subject: 'Hello', body: 'No financial markers here' },
      { parserCmd: FINANCE_STUB },
    );
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      expect(unknown.doc_type).toBe('unknown');
      expect(unknown.reconciliation.passed).toBe(false);
    }

    const unconfigured = await runFinanceParserSlot({ subject: 'A', body: 'B' }, {});
    expect(unconfigured).toMatchObject({ ok: false, code: 'parser_not_configured' });

    const unsafe = await runFinanceParserSlot(
      { subject: 'A', body: 'B' },
      { parserCmd: '/tmp/foo; rm -rf /' },
    );
    expect(unsafe).toMatchObject({ ok: false, code: 'parser_invalid_config' });

    const fromEnv = financeParserConfigFromEnv({
      NAMBOX_FINANCE_PARSER_CMD: FINANCE_STUB,
      NAMBOX_FINANCE_PARSER_TIMEOUT_MS: '5000',
    });
    expect(fromEnv.parserCmd).toBe(FINANCE_STUB);
    expect(fromEnv.timeoutMs).toBe(5000);

    // Must NOT fall back to v1 NAMBOX_ZOHO_PARSER_CMD; empty finance timeout must fall back to legacy timeout
    const noZohoCmdFallback = financeParserConfigFromEnv({
      NAMBOX_ZOHO_PARSER_CMD: ZOHO_STUB,
      NAMBOX_FINANCE_PARSER_TIMEOUT_MS: '',
      NAMBOX_ZOHO_PARSER_TIMEOUT_MS: '30000',
    });
    expect(noZohoCmdFallback.parserCmd).toBeUndefined();
    expect(noZohoCmdFallback.timeoutMs).toBe(30000);
  });

  it('rejects impossible calendar dates like 2026-02-31 in JSON v2 output', async () => {
    const res = await runFinanceParserSlot(
      {
        subject: 'Invoice',
        body: '',
        pdf_pages_text: [
          [
            'Vendor: Northwind Supplies Pvt Ltd',
            'Invoice No: INV-2026-0099',
            'Invoice Date: 2026-02-31',
            'Grand Total: 1000.00',
          ].join('\n'),
        ],
      },
      { parserCmd: FINANCE_STUB },
    );
    expect(res).toMatchObject({ ok: false, code: 'parser_invalid_output' });
  });
});
