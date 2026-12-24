# NamBox Zoho Parser Worker Slot (`V2-27`)

This directory is the isolated Python worker slot for the owner's tested Zoho reseller parser.

## Configuration

Set `NAMBOX_ZOHO_PARSER_CMD` in the untracked server `.env` (forwarded in `deploy/compose.yml`) to the absolute path of your parser script or executable **inside the `nambox` runtime environment** (for example, `/opt/nambox/zoho-worker/parser.py`).

### Container Deployment Note
The default `deploy/Dockerfile` ships a minimal Node.js runtime image without Python or `zoho-worker/` baked in. When deploying via Docker Compose with a custom parser:
1. Mount your host parser directory read-only into the `nambox` container (e.g. `../zoho-worker:/opt/nambox/zoho-worker:ro` in a local compose override alongside `deploy/compose.yml`).
2. Either supply a standalone Linux Arm64 executable for `NAMBOX_ZOHO_PARSER_CMD`, or build a thin local overlay image `FROM nambox-server:local` that installs `python3` if your drop-in parser is a `.py` script.

When `NAMBOX_ZOHO_PARSER_CMD` is unset, NamBox fails closed (`503 parser_not_configured`) and never spawns a subprocess.

## Stdin / Stdout Contract (Version 1)

- **Stdin (JSON):**
  ```json
  {
    "version": 1,
    "subject": "Payment received for Order 4471",
    "body": "Customer: Apex Diagnostics\nAmount: ₹12,500.00\nInvoice: INV-4471",
    "attachment_name": "optional.pdf"
  }
  ```
- **Stdout (JSON):**
  ```json
  {
    "ok": true,
    "deal_hint": {
      "customer_name": "Apex Diagnostics",
      "invoice_number": "INV-4471",
      "po_number": "PO-991",
      "sale_amount_paise": 1250000,
      "vendor_cost_paise": 900000,
      "gst_fees_paise": 50000,
      "stage_hint": "payment_received"
    }
  }
  ```

## Safety Rules

- All currency amounts are exact integer **paise** (never floating-point rupees).
- The worker only parses and returns hints — it never writes to Zoho directly.
- Every Zoho filing write goes through NamBox's §11 `zoho.file_deal` ActionProposal and requires explicit owner approval.
