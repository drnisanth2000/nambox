"""Tests for the Indian ID detectors and the HTTP service. Synthetic numbers only:
the Aadhaar examples are made-up digits that happen to pass the check digit."""

import json
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

from analyzer import analyze, build_analyzer
from recognizers import verhoeff_valid

ENGINE = build_analyzer()


def types_in(text: str) -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for f in analyze(ENGINE, text):
        found.setdefault(f["type"], set()).add(text[f["start"]:f["end"]])
    return found


class IndianIds(unittest.TestCase):
    def test_aadhaar_needs_a_valid_check_digit(self) -> None:
        self.assertTrue(verhoeff_valid("234567890124"))
        self.assertFalse(verhoeff_valid("234567890123"))
        self.assertIn("2345 6789 0124", types_in("Aadhaar 2345 6789 0124").get("IN_AADHAAR", set()))
        self.assertNotIn("IN_AADHAAR", types_in("Aadhaar 2345 6789 0123"))

    def test_pan_gstin_ifsc(self) -> None:
        found = types_in("PAN ABCPK1234F, GSTIN 29ABCDE1234F1Z5, IFSC UTIB0001234.")
        self.assertIn("ABCPK1234F", found["IN_PAN"])
        self.assertIn("29ABCDE1234F1Z5", found["IN_GSTIN"])
        self.assertIn("UTIB0001234", found["IN_IFSC"])

    def test_mobile_numbers(self) -> None:
        for number in ["9876543210", "+91 98765 43210", "098765 43210"]:
            found = types_in(f"Call me on {number} today")
            self.assertTrue(any(number in v or v in number for v in found.get("IN_PHONE", set())), number)

    def test_long_numbers_are_reported_as_possible_accounts(self) -> None:
        self.assertIn("123456789012", types_in("a/c 123456789012").get("IN_BANK_ACCOUNT", set()))

    def test_company_names_by_their_suffix(self) -> None:
        found = types_in("Invoice from Sunrise Traders Pvt Ltd for Rao & Co. via Axis Bank.")
        orgs = found.get("ORGANIZATION", set())
        self.assertTrue({"Axis Bank", "Rao & Co."} <= orgs, orgs)
        self.assertTrue(any(o.startswith("Sunrise Traders Pvt Ltd") for o in orgs), orgs)
        self.assertNotIn("ORGANIZATION", types_in("the bank said it is fine"))

    def test_people_and_places(self) -> None:
        found = types_in("Thanks, Meera Iyer. See you in Bengaluru.")
        self.assertIn("Meera Iyer", found.get("PERSON", set()))
        self.assertIn("Bengaluru", found.get("LOCATION", set()))


class Service(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import app

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()

    def post(self, body: bytes) -> tuple[int, dict]:
        request = urllib.request.Request(f"{self.base}/analyze", data=body, method="POST",
                                         headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def test_analyze(self) -> None:
        status, body = self.post(json.dumps({"text": "PAN ABCPK1234F"}).encode())
        self.assertEqual(status, 200)
        self.assertEqual(body["findings"][0]["type"], "IN_PAN")

    def test_refuses_bad_and_oversized_requests(self) -> None:
        self.assertEqual(self.post(b"{not json")[0], 400)
        self.assertEqual(self.post(json.dumps({"text": 5}).encode())[0], 400)
        self.assertEqual(self.post(json.dumps({"text": "x" * 70000}).encode())[0], 413)

    def test_health(self) -> None:
        with urllib.request.urlopen(f"{self.base}/health") as response:
            self.assertEqual(json.load(response), {"ok": True})


if __name__ == "__main__":
    unittest.main()
