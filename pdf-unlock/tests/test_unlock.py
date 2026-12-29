import base64
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request

# Ensure pdf-unlock/app.py is importable whether run from repo root or pdf-unlock/
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as unlock_app  # noqa: E402


class _FakePage:
    def __init__(self, text: str) -> None:
        self._text = text

    def get_text(self, mode: str = "text") -> str:
        return self._text


class _FakeDoc:
    def __init__(self, pages, encrypted: bool = False, valid_password: str = "synth-pass-123") -> None:
        self._pages = [_FakePage(t) for t in pages]
        self.needs_pass = encrypted
        self._valid_password = valid_password
        self.closed = False

    @property
    def page_count(self) -> int:
        return len(self._pages)

    def __len__(self) -> int:
        return len(self._pages)

    def __getitem__(self, idx: int) -> _FakePage:
        return self._pages[idx]

    def authenticate(self, password: str) -> int:
        if password == self._valid_password:
            self.needs_pass = False
            return 1
        return 0

    def tobytes(self, encryption: int = 0) -> bytes:
        return b"%PDF-1.4\n%SYNTHETIC-UNLOCKED\n%%EOF"

    def close(self) -> None:
        self.closed = True


class _FakeTools:
    def __init__(self) -> None:
        self.display_errors_calls = []

    def mupdf_display_errors(self, value: bool) -> None:
        self.display_errors_calls.append(value)


class _FakeFitz:
    PDF_ENCRYPT_NONE = 0

    def __init__(self) -> None:
        self.last_doc = None
        self.TOOLS = _FakeTools()

    def open(self, stream, filetype: str = "pdf") -> _FakeDoc:
        raw = bytes(stream)
        if not raw.startswith(b"%PDF-"):
            raise ValueError("not a pdf")
        encrypted = b"ENCRYPTED" in raw
        doc = _FakeDoc(
            pages=["TAX INVOICE\nVendor: Northwind Supplies Pvt Ltd\nGrand Total: 11800.00"],
            encrypted=encrypted,
            valid_password="synth-pass-123",
        )
        self.last_doc = doc
        return doc


class PdfUnlockTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fake_fitz = _FakeFitz()
        self.server = unlock_app.create_server("127.0.0.1", 0, fitz_module=self.fake_fitz)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _post(self, path: str, payload: dict):
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def test_health_endpoint(self) -> None:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health") as resp:
            self.assertEqual(resp.status, 200)
            body = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(body["ok"])
            self.assertEqual(body["service"], "pdf-unlock")

    def test_unencrypted_pdf_extracts_pages_in_memory(self) -> None:
        b64 = base64.b64encode(b"%PDF-1.4\nPLAIN\n%%EOF").decode("ascii")
        status, body = self._post("/unlock-extract", {"pdf_base64": b64})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["page_count"], 1)
        self.assertIn("Northwind Supplies Pvt Ltd", body["pages_text"][0])
        self.assertNotIn("unlocked_pdf_base64", body)
        self.assertTrue(self.fake_fitz.last_doc.closed)

    def test_encrypted_pdf_rejects_missing_or_wrong_password(self) -> None:
        b64 = base64.b64encode(b"%PDF-1.4\nENCRYPTED\n%%EOF").decode("ascii")
        status_missing, body_missing = self._post("/unlock-extract", {"pdf_base64": b64})
        self.assertEqual(status_missing, 422)
        self.assertEqual(body_missing["code"], "invalid_password")

        status_wrong, body_wrong = self._post(
            "/unlock-extract", {"pdf_base64": b64, "password": "wrong-password"}
        )
        self.assertEqual(status_wrong, 422)
        self.assertEqual(body_wrong["code"], "invalid_password")
        self.assertTrue(self.fake_fitz.last_doc.closed)

    def test_encrypted_pdf_unlocks_with_valid_password_and_returns_unlocked_bytes(self) -> None:
        b64 = base64.b64encode(b"%PDF-1.4\nENCRYPTED\n%%EOF").decode("ascii")
        status, body = self._post(
            "/unlock-extract",
            {
                "pdf_base64": b64,
                "password": "synth-pass-123",
                "return_unlocked_pdf": True,
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["page_count"], 1)
        unlocked = base64.b64decode(body["unlocked_pdf_base64"])
        self.assertTrue(unlocked.startswith(b"%PDF-1.4"))
        self.assertTrue(self.fake_fitz.last_doc.closed)

    def test_invalid_base64_fails_closed(self) -> None:
        status, body = self._post("/unlock-extract", {"pdf_base64": "!!!not-base64!!!"})
        self.assertEqual(status, 422)
        self.assertEqual(body["code"], "invalid_base64")

    def test_string_false_return_unlocked_pdf_is_not_truthy(self) -> None:
        b64 = base64.b64encode(b"%PDF-1.4\nPLAIN\n%%EOF").decode("ascii")
        status, body = self._post(
            "/unlock-extract",
            {"pdf_base64": b64, "return_unlocked_pdf": "false"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertNotIn("unlocked_pdf_base64", body)
        self.assertIn(False, self.fake_fitz.TOOLS.display_errors_calls)


if __name__ == "__main__":
    unittest.main()
