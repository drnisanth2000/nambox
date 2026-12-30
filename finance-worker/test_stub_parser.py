import json
import os
import subprocess
import sys
import unittest

STUB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stub_parser.py")


class FinanceWorkerStubTests(unittest.TestCase):
    def _run(self, payload: dict) -> dict:
        proc = subprocess.run(
            [sys.executable, STUB_PATH],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            check=True,
        )
        return json.loads(proc.stdout)

    def test_v1_backward_compatibility(self) -> None:
        out = self._run(
            {
                "version": 1,
                "subject": "Vendor Invoice INV-2026-0011",
                "body": "Customer: Contoso Clinic\nAmount ₹12,500.00\nCost ₹9,000.00\nCost receipt",
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["deal_hint"]["customer_name"], "Contoso Clinic")
        self.assertEqual(out["deal_hint"]["sale_amount_paise"], 1250000)
        self.assertEqual(out["deal_hint"]["vendor_cost_paise"], 900000)
        self.assertEqual(out["deal_hint"]["stage_hint"], "cost_receipt")

    def test_v2_synthetic_invoice_exact_paise(self) -> None:
        out = self._run(
            {
                "version": 2,
                "subject": "Tax Invoice INV-2026-0042",
                "body": "Attached PDF.",
                "attachment_name": "northwind.pdf",
                "pdf_pages_text": [
                    "\n".join(
                        [
                            "Vendor: Northwind Supplies Pvt Ltd",
                            "Vendor GSTIN: 29AAACN0001A1Z5",
                            "Buyer GSTIN: 29AABCB0002B1Z9",
                            "Invoice No: INV-2026-0042",
                            "Invoice Date: 2026-05-14",
                            "ITEM | Server Rack | 2 | 5000.00 | 0.00 | 10000.00",
                            "Subtotal: 10000.00",
                            "Total Tax: 1800.00",
                            "Grand Total: 11800.00",
                        ]
                    )
                ],
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["doc_type"], "invoice")
        self.assertTrue(out["reconciliation"]["passed"])
        self.assertEqual(out["invoice_hint"]["grand_total_paise"], 1180000)

    def test_v2_synthetic_bank_statement_exact_paise(self) -> None:
        out = self._run(
            {
                "version": 2,
                "subject": "Statement",
                "body": "",
                "pdf_pages_text": [
                    "\n".join(
                        [
                            "Bank: Synthetic Metro Bank",
                            "Account: XXXX4321",
                            "Period: 2026-05-01 to 2026-05-31",
                            "Opening Balance: 50000.00",
                            "TXN | 2026-05-10 | NEFT Client | 0.00 | 10000.00 | 60000.00",
                            "TXN | 2026-05-14 | Vendor Bill | 11800.00 | 0.00 | 48200.00",
                            "Closing Balance: 48200.00",
                        ]
                    )
                ],
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["doc_type"], "bank_statement")
        self.assertTrue(out["reconciliation"]["passed"])
        self.assertEqual(out["statement_hint"]["closing_balance_paise"], 4820000)

    def test_v2_prefers_explicit_invoice_no_over_heading_next_line(self) -> None:
        out = self._run(
            {
                "version": 2,
                "subject": "Monthly document",
                "body": "",
                "pdf_pages_text": [
                    "TAX INVOICE\nVendor: Northwind Supplies Pvt Ltd\nInvoice No: INV-2026-0042\nInvoice Date: 2026-05-14\nGrand Total: 1000.00"
                ],
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["doc_type"], "invoice")
        self.assertEqual(out["invoice_hint"]["invoice_number"], "INV-2026-0042")

    def test_v2_missing_financial_amounts_fails_reconciliation(self) -> None:
        out = self._run(
            {
                "version": 2,
                "subject": "Doc",
                "body": "",
                "pdf_pages_text": [
                    "Vendor: Northwind Supplies Pvt Ltd\nInvoice No: INV-2026-0042\nInvoice Date: 2026-05-14"
                ],
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["doc_type"], "invoice")
        self.assertFalse(out["reconciliation"]["passed"])
        self.assertIn("missing_financial_amounts", out["reconciliation"]["checks"])

    def test_v2_invoice_notes_does_not_match_invoice_no_label(self) -> None:
        out = self._run(
            {
                "version": 2,
                "subject": "Invoice INV-2026-0042",
                "body": "Invoice Notes: annual charges",
                "pdf_pages_text": [
                    "Vendor: Northwind Supplies Pvt Ltd\nInvoice No: INV-2026-0042\nInvoice Date: 2026-05-14\nGrand Total: 1000.00"
                ],
            }
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["doc_type"], "invoice")
        self.assertEqual(out["invoice_hint"]["invoice_number"], "INV-2026-0042")


if __name__ == "__main__":
    unittest.main()
