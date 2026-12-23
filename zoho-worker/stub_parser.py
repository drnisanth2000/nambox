#!/usr/bin/env python3
"""
GB10 (V2-27): Synthetic stub / contract reference for the isolated Python Zoho parser worker.

Drop-in contract:
  - Reads one JSON object from stdin:
      {"version": 1, "subject": "...", "body": "...", "attachment_name": "..."}
  - Writes one JSON object to stdout:
      {"ok": true, "deal_hint": {
          "customer_name": "...",
          "invoice_number": "...",
          "po_number": "...",
          "sale_amount_paise": 1250000,
          "vendor_cost_paise": 900000,
          "gst_fees_paise": 50000,
          "stage_hint": "payment_received"
      }}
  - Never accesses network or writes to Zoho directly. All Zoho writes stay
    approval-gated through NamBox's §11 ActionProposal pipeline.
"""
import json
import re
import sys


INV_RE = re.compile(r"\b(?:INVOICE|INV)[-#:\s]+(?:INV-)?([A-Z0-9-]{3,32})\b", re.IGNORECASE)
PO_RE = re.compile(r"\b(?:P\.O\.|PO)[-#:\s]+(?:PO-)?([A-Z0-9-]{3,32})\b", re.IGNORECASE)
INR_RE = re.compile(r"(?:₹|INR|Rs\.?)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.IGNORECASE)
CUST_RE = re.compile(r"(?:Customer|Client|Buyer)\s*:\s*([^\r\n]{2,80})", re.IGNORECASE)


def to_paise(raw_amount: str) -> int:
    cleaned = raw_amount.replace(",", "").strip()
    if "." in cleaned:
        whole, frac = cleaned.split(".", 1)
        frac = (frac + "00")[:2]
        return int(whole) * 100 + int(frac)
    return int(cleaned) * 100


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        json.dump({"ok": False, "error": "invalid_json"}, sys.stdout)
        return 1

    subject = str(payload.get("subject", "") or "")
    body = str(payload.get("body", "") or "")
    combined = f"{subject}\n{body}"

    hint = {}
    cust = CUST_RE.search(combined)
    if cust:
        hint["customer_name"] = cust.group(1).strip()

    inv = INV_RE.search(combined)
    if inv:
        hint["invoice_number"] = f"INV-{inv.group(1).strip()}"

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

    json.dump({"ok": True, "deal_hint": hint}, sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
