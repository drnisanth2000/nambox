#!/usr/bin/env python3
"""
W2-D1 / W2-D2: Synthetic stdlib-only reference implementation for the parse-only
NamBox Finance Parser worker (`finance-worker/`).

Supports both:
  - JSON v1 (backward-compatible with `zoho-worker/stub_parser.py`)
  - JSON v2 (vendor-neutral `invoice` / `bank_statement` / `unknown` with exact integer paise)

Strict guarantees:
  - Zero Zoho/Odoo/Tally imports
  - Zero network calls, zero disk writes, zero stderr/stdout logging of document content
  - Exact Decimal -> integer paise conversion
"""
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import re
import sys
from typing import Any, Dict, List, Optional


EXPLICIT_INV_RE = re.compile(
    r"\b(?:INVOICE[ \t]*(?:NO\.?\b|NUMBER\b|#)|INV[ \t]*(?:NO\.?\b|#))[ \t]*[:#-]?[ \t]*([A-Z0-9][A-Z0-9/-]{2,32})\b",
    re.IGNORECASE,
)
INV_RE = re.compile(r"\b(?:INVOICE|INV)(?:[-#:]|[ \t]+)(?:INV-)?([A-Z0-9][A-Z0-9/-]{2,32})\b", re.IGNORECASE)
PO_RE = re.compile(r"\b(?:P\.O\.|PO)[-#:\s]+(?:PO-)?([A-Z0-9-]{3,32})\b", re.IGNORECASE)
INR_RE = re.compile(r"(?:₹|INR|Rs\.?)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
CUST_RE = re.compile(r"(?:Customer|Client|Buyer)\s*:\s*([^\r\n]{2,80})", re.IGNORECASE)
VENDOR_RE = re.compile(r"(?:Vendor|Supplier|From)\s*:\s*([^\r\n]{2,100})", re.IGNORECASE)
VENDOR_GSTIN_RE = re.compile(r"Vendor\s*GSTIN\s*:\s*([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])", re.IGNORECASE)
BUYER_GSTIN_RE = re.compile(r"Buyer\s*GSTIN\s*:\s*([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])", re.IGNORECASE)
ISO_DATE_RE = re.compile(r"(?:Invoice\s*Date|Date)\s*:\s*(\d{4}-\d{2}-\d{2})", re.IGNORECASE)
SUBTOTAL_RE = re.compile(r"Subtotal\s*:\s*(?:₹|INR|Rs\.?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
TAX_RE = re.compile(r"(?:Total\s*Tax|GST)\s*:\s*(?:₹|INR|Rs\.?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
GRAND_TOTAL_RE = re.compile(r"Grand\s*Total\s*:\s*(?:₹|INR|Rs\.?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
LINE_ITEM_RE = re.compile(
    r"^ITEM\s*\|\s*(?P<desc>[^|]+?)\s*\|\s*(?P<qty>\d+)\s*\|\s*(?P<unit>[0-9,]+(?:\.[0-9]{1,2})?)\s*\|\s*(?P<disc>[0-9,]+(?:\.[0-9]{1,2})?)\s*\|\s*(?P<net>[0-9,]+(?:\.[0-9]{1,2})?)\s*$",
    re.IGNORECASE | re.MULTILINE,
)

BANK_RE = re.compile(r"Bank\s*:\s*([^\r\n]{2,100})", re.IGNORECASE)
ACCT_MASK_RE = re.compile(r"Account\s*:\s*(X{4}\d{4})", re.IGNORECASE)
PERIOD_RE = re.compile(r"Period\s*:\s*(\d{4}-\d{2}-\d{2})\s*to\s*(\d{4}-\d{2}-\d{2})", re.IGNORECASE)
OPENING_RE = re.compile(r"Opening\s*Balance\s*:\s*(?:₹|INR|Rs\.?)?\s*(-?[0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
CLOSING_RE = re.compile(r"Closing\s*Balance\s*:\s*(?:₹|INR|Rs\.?)?\s*(-?[0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
STMT_ROW_RE = re.compile(
    r"^TXN\s*\|\s*(?P<date>\d{4}-\d{2}-\d{2})\s*\|\s*(?P<desc>[^|]+?)\s*\|\s*(?P<debit>[0-9,]+(?:\.[0-9]{1,2})?)\s*\|\s*(?P<credit>[0-9,]+(?:\.[0-9]{1,2})?)(?:\s*\|\s*(?P<bal>-?[0-9,]+(?:\.[0-9]{1,2})?))?\s*$",
    re.IGNORECASE | re.MULTILINE,
)


def to_paise(raw_amount: str) -> int:
    cleaned = raw_amount.replace(",", "").strip()
    try:
        dec = Decimal(cleaned)
    except InvalidOperation as exc:
        raise ValueError("invalid_decimal") from exc
    return int((dec * Decimal(100)).to_integral_value(rounding=ROUND_HALF_UP))


def _find_invoice_number(text: str) -> Optional[str]:
    explicit = EXPLICIT_INV_RE.search(text)
    if explicit:
        return explicit.group(1).strip()
    fallback = INV_RE.search(text)
    if fallback:
        return fallback.group(1).strip()
    return None


def handle_v1(payload: Dict[str, Any]) -> Dict[str, Any]:
    subject = str(payload.get("subject", "") or "")
    body = str(payload.get("body", "") or "")
    combined = f"{subject}\n{body}"

    hint: Dict[str, Any] = {}
    cust = CUST_RE.search(combined)
    if cust:
        hint["customer_name"] = cust.group(1).strip()

    raw_inv = _find_invoice_number(combined)
    if raw_inv:
        hint["invoice_number"] = raw_inv if raw_inv.upper().startswith("INV-") else f"INV-{raw_inv}"

    po = PO_RE.search(combined)
    if po:
        hint["po_number"] = f"PO-{po.group(1).strip()}"

    amounts = [to_paise(m.group(1)) for m in INR_RE.finditer(combined)]
    if amounts:
        hint["sale_amount_paise"] = amounts[0]
    if len(amounts) >= 2:
        hint["vendor_cost_paise"] = amounts[1]

    lower = combined.lower()
    if "cost receipt" in lower or "vendor invoice" in lower:
        hint["stage_hint"] = "cost_receipt"
    elif "vendor purchase" in lower or "purchase order" in lower:
        hint["stage_hint"] = "vendor_purchase"
    elif "payment received" in lower or "paid" in lower:
        hint["stage_hint"] = "payment_received"

    return {"ok": True, "deal_hint": hint}


def parse_invoice_v2(combined: str) -> Optional[Dict[str, Any]]:
    inv_num = _find_invoice_number(combined)
    vendor_m = VENDOR_RE.search(combined)
    date_m = ISO_DATE_RE.search(combined)
    if not (inv_num and vendor_m and date_m):
        return None

    line_items: List[Dict[str, Any]] = []
    for m in LINE_ITEM_RE.finditer(combined):
        line_items.append({
            "description": m.group("desc").strip(),
            "quantity": int(m.group("qty")),
            "unit_price_paise": to_paise(m.group("unit")),
            "discount_paise": to_paise(m.group("disc")),
            "line_net_paise": to_paise(m.group("net")),
        })

    sub_m = SUBTOTAL_RE.search(combined)
    tax_m = TAX_RE.search(combined)
    grand_m = GRAND_TOTAL_RE.search(combined)

    has_financial_data = bool(line_items or sub_m is not None or grand_m is not None)
    subtotal_paise = to_paise(sub_m.group(1)) if sub_m else sum(i["line_net_paise"] for i in line_items)
    total_tax_paise = to_paise(tax_m.group(1)) if tax_m else 0
    grand_total_paise = to_paise(grand_m.group(1)) if grand_m else subtotal_paise + total_tax_paise

    checks: List[str] = []
    passed = has_financial_data
    if not has_financial_data:
        checks.append("missing_financial_amounts")
    if line_items:
        lines_ok = all(
            (i["unit_price_paise"] - i["discount_paise"]) * i["quantity"] == i["line_net_paise"]
            for i in line_items
        )
        checks.append("line_math_ok" if lines_ok else "line_math_mismatch")
        passed = passed and lines_ok

        sum_ok = sum(i["line_net_paise"] for i in line_items) == subtotal_paise
        checks.append("subtotal_sum_ok" if sum_ok else "subtotal_sum_mismatch")
        passed = passed and sum_ok

    if has_financial_data:
        grand_ok = subtotal_paise + total_tax_paise == grand_total_paise
        checks.append("grand_total_ok" if grand_ok else "grand_total_mismatch")
        passed = passed and grand_ok

    v_gstin = VENDOR_GSTIN_RE.search(combined)
    b_gstin = BUYER_GSTIN_RE.search(combined)
    po_m = PO_RE.search(combined)

    invoice_hint: Dict[str, Any] = {
        "vendor_name": vendor_m.group(1).strip(),
        "invoice_number": inv_num,
        "invoice_date": date_m.group(1).strip(),
        "currency": "INR",
        "line_items": line_items,
        "subtotal_paise": subtotal_paise,
        "total_tax_paise": total_tax_paise,
        "grand_total_paise": grand_total_paise,
    }
    if v_gstin:
        invoice_hint["vendor_gstin"] = v_gstin.group(1).upper()
    if b_gstin:
        invoice_hint["buyer_gstin"] = b_gstin.group(1).upper()
    if po_m:
        invoice_hint["po_number"] = f"PO-{po_m.group(1).strip()}"

    return {
        "ok": True,
        "doc_type": "invoice",
        "reconciliation": {"passed": passed, "checks": checks},
        "invoice_hint": invoice_hint,
    }


def parse_statement_v2(combined: str) -> Optional[Dict[str, Any]]:
    bank_m = BANK_RE.search(combined)
    period_m = PERIOD_RE.search(combined)
    open_m = OPENING_RE.search(combined)
    close_m = CLOSING_RE.search(combined)
    if not (bank_m and period_m and open_m and close_m):
        return None

    rows: List[Dict[str, Any]] = []
    for m in STMT_ROW_RE.finditer(combined):
        row: Dict[str, Any] = {
            "date": m.group("date"),
            "description": m.group("desc").strip(),
            "debit_paise": to_paise(m.group("debit")),
            "credit_paise": to_paise(m.group("credit")),
        }
        if m.group("bal") is not None:
            row["balance_paise"] = to_paise(m.group("bal"))
        rows.append(row)

    opening = to_paise(open_m.group(1))
    closing = to_paise(close_m.group(1))
    total_debit = sum(r["debit_paise"] for r in rows)
    total_credit = sum(r["credit_paise"] for r in rows)

    balance_ok = opening + total_credit - total_debit == closing
    checks = [
        "opening_plus_credit_minus_debit_eq_closing" if balance_ok else "closing_balance_mismatch",
        f"row_count_{len(rows)}",
    ]

    acct_m = ACCT_MASK_RE.search(combined)
    statement_hint: Dict[str, Any] = {
        "bank_name": bank_m.group(1).strip(),
        "currency": "INR",
        "period_start": period_m.group(1),
        "period_end": period_m.group(2),
        "opening_balance_paise": opening,
        "closing_balance_paise": closing,
        "total_debit_paise": total_debit,
        "total_credit_paise": total_credit,
        "row_count": len(rows),
        "rows": rows,
    }
    if acct_m:
        statement_hint["account_mask"] = acct_m.group(1).upper()

    return {
        "ok": True,
        "doc_type": "bank_statement",
        "reconciliation": {"passed": balance_ok, "checks": checks},
        "statement_hint": statement_hint,
    }


def handle_v2(payload: Dict[str, Any]) -> Dict[str, Any]:
    subject = str(payload.get("subject", "") or "")
    body = str(payload.get("body", "") or "")
    pages = payload.get("pdf_pages_text")
    pages_text = "\n".join(str(p) for p in pages) if isinstance(pages, list) else ""
    combined = f"{subject}\n{body}\n{pages_text}"

    inv = parse_invoice_v2(combined)
    if inv is not None:
        return inv

    stmt = parse_statement_v2(combined)
    if stmt is not None:
        return stmt

    return {
        "ok": True,
        "doc_type": "unknown",
        "reconciliation": {"passed": False, "checks": ["no_matching_pattern"]},
    }


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        json.dump({"ok": False, "error": "invalid_json"}, sys.stdout)
        return 1

    if not isinstance(payload, dict):
        json.dump({"ok": False, "error": "invalid_payload"}, sys.stdout)
        return 1

    version = payload.get("version", 1)
    result = handle_v2(payload) if version == 2 else handle_v1(payload)
    json.dump(result, sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
