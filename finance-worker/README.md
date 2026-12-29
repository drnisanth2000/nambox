# NamBox Parse-Only Finance Worker (`finance-worker/`)

Vendor-neutral, parse-only stdin/stdout worker contract (**JSON v2**, backward-compatible with **JSON v1** from `zoho-worker/`).

## Rules

- **Parse-only:** Zero Zoho/Odoo/Tally imports, zero network calls, zero disk writes.
- **Exact integer paise:** Every currency field is an exact integer in paise (`INR * 100`). Never emit floating-point rupees.
- **Privacy:** Never log `pdf_pages_text`, document bodies, GSTINs, or account numbers. Only masked account suffixes (e.g. `XXXX1234`) are permitted in `statement_hint.account_mask`.
- **Approval boundary:** Accounting writes happen exclusively inside NamBox's §11 `action_proposals` approval flow (`server/src/accounting/`).

## JSON v2 Contract

### Input (`stdin`)

```json
{
  "version": 2,
  "subject": "Invoice INV-2026-0042 from Northwind Supplies Pvt Ltd",
  "body": "Please find attached tax invoice.",
  "attachment_name": "northwind-inv-0042.pdf",
  "pdf_pages_text": ["TAX INVOICE\nVendor: Northwind Supplies Pvt Ltd\n..."]
}
```

### Output (`stdout`)

```json
{
  "ok": true,
  "doc_type": "invoice",
  "reconciliation": {
    "passed": true,
    "checks": ["line_items_sum_ok", "grand_total_ok"]
  },
  "invoice_hint": {
    "vendor_name": "Northwind Supplies Pvt Ltd",
    "vendor_gstin": "29AAACN0001A1Z5",
    "buyer_gstin": "29AABCB0002B1Z9",
    "invoice_number": "INV-2026-0042",
    "invoice_date": "2026-05-14",
    "currency": "INR",
    "line_items": [
      {
        "description": "Cloud Server Rack",
        "quantity": 2,
        "unit_price_paise": 500000,
        "discount_paise": 0,
        "line_net_paise": 1000000
      }
    ],
    "subtotal_paise": 1000000,
    "total_tax_paise": 180000,
    "grand_total_paise": 1180000
  }
}
```

## Synthetic Stub (`stub_parser.py`)

`stub_parser.py` is a 100% synthetic Python 3.12 stdlib-only reference implementation used in CI and unit tests. Configure a private drop-in parser via `NAMBOX_FINANCE_PARSER_CMD=/path/to/adapter.py`.
