#!/usr/bin/env python3
"""
W2-D4 (Rule 6 Approved): Optional, opt-in in-memory PDF unlock & text extraction helper.

Security & privacy invariants:
  - Runs ONLY on an isolated `internal: true` Docker network (zero outbound network access).
  - Read-only filesystem compatible (`read_only: true`): ZERO disk writes, ZERO temp files.
  - Unlocks PDFs strictly in RAM via `fitz.open(stream=..., filetype="pdf")`.
  - Suppresses MuPDF C-level error output (`mupdf_display_errors(False)`) so crafted PDF
    content streams can NEVER leak into container stdout/stderr logs (CWE-532).
  - Serializes all native PyMuPDF operations behind `_FITZ_LOCK` (PyMuPDF is not thread-safe).
  - Caps request size at 16 MiB and releases intermediate copies eagerly to stay well within 256M RAM.
  - ZERO logging of PDF passwords, extracted text, filenames, or request bodies.
  - Wipes mutable byte buffers and runs `gc.collect()` in `finally` (`V2-25`).
"""
import base64
import gc
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import threading
from typing import Any, Dict, List, Optional, Tuple

try:
    import fitz  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - unit tests may inject a mock `fitz` module
    fitz = None  # type: ignore[assignment]


def _suppress_mupdf_logs(mod: Any) -> None:
    tools = getattr(mod, "TOOLS", None)
    if tools is not None:
        display_fn = getattr(tools, "mupdf_display_errors", None)
        if callable(display_fn):
            try:
                display_fn(False)
            except Exception:
                pass


if fitz is not None:
    _suppress_mupdf_logs(fitz)


# 16 MiB JSON payload cap (~12 MiB raw PDF) keeps peak RSS safely inside 256M container limit.
MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_PDF_PAGES = 200
_FITZ_LOCK = threading.Lock()


def _wipe_bytearray(buf: Optional[bytearray]) -> None:
    if buf is None:
        return
    try:
        for idx in range(len(buf)):
            buf[idx] = 0
        buf.clear()
    except Exception:
        pass


def unlock_and_extract_in_memory(
    pdf_base64: str,
    password: Optional[str] = None,
    return_unlocked_pdf: bool = False,
    fitz_module: Any = None,
) -> Tuple[int, Dict[str, Any]]:
    """
    Decodes base64 PDF into RAM, optionally authenticates with `password`, extracts page text,
    and optionally serializes an unencrypted PDF back to base64 — all in RAM, serialized via
    `_FITZ_LOCK`, suppressing MuPDF logs and wiping mutable buffers in `finally`.
    """
    mod = fitz_module if fitz_module is not None else fitz
    if mod is None:
        return 503, {"ok": False, "code": "pymupdf_unavailable", "message": "PyMuPDF runtime is not available"}

    _suppress_mupdf_logs(mod)

    if not isinstance(pdf_base64, str) or not pdf_base64.strip():
        return 422, {"ok": False, "code": "invalid_params", "message": "pdf_base64 must be a non-empty string"}

    pdf_buf: Optional[bytearray] = None
    unlocked_buf: Optional[bytearray] = None
    doc: Any = None
    try:
        try:
            decoded = base64.b64decode(pdf_base64.encode("ascii"), validate=True)
        except Exception:
            return 422, {"ok": False, "code": "invalid_base64", "message": "pdf_base64 is not valid base64"}
        finally:
            pdf_base64 = ""

        if not decoded:
            return 422, {"ok": False, "code": "empty_pdf", "message": "Decoded PDF payload is empty"}

        pdf_buf = bytearray(decoded)
        del decoded

        with _FITZ_LOCK:
            try:
                stream_view = memoryview(pdf_buf)
                try:
                    doc = mod.open(stream=stream_view, filetype="pdf")
                except TypeError:
                    doc = mod.open(stream=bytes(pdf_buf), filetype="pdf")
                finally:
                    stream_view.release()
            except Exception:
                return 422, {"ok": False, "code": "invalid_pdf", "message": "Unable to parse PDF stream"}

            if getattr(doc, "needs_pass", False):
                if not isinstance(password, str) or password == "":
                    return 422, {
                        "ok": False,
                        "code": "invalid_password",
                        "message": "PDF is encrypted and requires a password",
                    }
                auth_ok = bool(doc.authenticate(password))
                if not auth_ok:
                    return 422, {
                        "ok": False,
                        "code": "invalid_password",
                        "message": "PDF password is incorrect",
                    }

            page_count = int(getattr(doc, "page_count", len(doc)))
            if page_count > MAX_PDF_PAGES:
                return 422, {
                    "ok": False,
                    "code": "too_many_pages",
                    "message": f"PDF exceeds maximum page limit ({MAX_PDF_PAGES})",
                }

            pages_text: List[str] = []
            for idx in range(page_count):
                page = doc[idx]
                pages_text.append(str(page.get_text("text") or ""))

            response: Dict[str, Any] = {
                "ok": True,
                "page_count": page_count,
                "pages_text": pages_text,
            }

            if return_unlocked_pdf:
                encrypt_none = getattr(mod, "PDF_ENCRYPT_NONE", 0)
                unlocked_bytes = doc.tobytes(encryption=encrypt_none)
                unlocked_buf = bytearray(unlocked_bytes)
                del unlocked_bytes
                # Wipe input PDF buffer before allocating base64 output to minimize peak RAM
                _wipe_bytearray(pdf_buf)
                pdf_buf = None
                response["unlocked_pdf_base64"] = base64.b64encode(memoryview(unlocked_buf)).decode("ascii")

            return 200, response
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass
            doc = None
        _wipe_bytearray(pdf_buf)
        _wipe_bytearray(unlocked_buf)
        password = None
        gc.collect()


class PdfUnlockHandler(BaseHTTPRequestHandler):
    fitz_module: Any = None

    def log_message(self, format: str, *args: Any) -> None:
        # Strict privacy: never log request bodies, passwords, headers, or PDF text.
        return

    def _send_json(self, status: int, body: Dict[str, Any]) -> None:
        encoded = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"ok": True, "service": "pdf-unlock"})
            return
        self._send_json(404, {"ok": False, "code": "not_found", "message": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/unlock-extract":
            self._send_json(404, {"ok": False, "code": "not_found", "message": "Not found"})
            return

        raw_len = self.headers.get("Content-Length")
        try:
            content_len = int(raw_len) if raw_len is not None else -1
        except ValueError:
            self._send_json(400, {"ok": False, "code": "invalid_length", "message": "Invalid Content-Length"})
            return

        if content_len <= 0:
            self._send_json(400, {"ok": False, "code": "empty_body", "message": "Request body is required"})
            return
        if content_len > MAX_REQUEST_BYTES:
            self._send_json(413, {"ok": False, "code": "payload_too_large", "message": "Payload exceeds 16 MiB limit"})
            return

        raw_body = bytearray(self.rfile.read(content_len))
        payload: Optional[Dict[str, Any]] = None
        try:
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(400, {"ok": False, "code": "invalid_json", "message": "Request body must be valid JSON"})
                return
            finally:
                # Release & wipe raw request body immediately before base64 decode to cut peak RAM.
                _wipe_bytearray(raw_body)

            if not isinstance(parsed, dict):
                self._send_json(422, {"ok": False, "code": "invalid_params", "message": "Request body must be a JSON object"})
                return
            payload = parsed
            pdf_b64 = payload.pop("pdf_base64", "")
            pw = payload.pop("password", None)
            want_pdf = payload.pop("return_unlocked_pdf", False) is True
            payload.clear()
            payload = None

            status, result = unlock_and_extract_in_memory(
                pdf_base64=pdf_b64,
                password=pw,
                return_unlocked_pdf=want_pdf,
                fitz_module=self.fitz_module,
            )
            pdf_b64 = ""
            pw = None
            self._send_json(status, result)
        finally:
            _wipe_bytearray(raw_body)
            if payload is not None:
                payload.clear()
            gc.collect()


def create_server(host: str = "0.0.0.0", port: int = 5002, fitz_module: Any = None) -> ThreadingHTTPServer:
    class BoundHandler(PdfUnlockHandler):
        pass

    BoundHandler.fitz_module = fitz_module
    return ThreadingHTTPServer((host, port), BoundHandler)


def main() -> None:
    port = int(os.environ.get("PDF_UNLOCK_PORT", "5002"))
    server = create_server("0.0.0.0", port)
    server.serve_forever()


if __name__ == "__main__":
    main()
