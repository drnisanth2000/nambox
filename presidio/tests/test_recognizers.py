"""Tests for the Indian ID detectors and the HTTP service. Synthetic numbers only:
the Aadhaar examples are made-up digits that happen to pass the check digit."""

import json
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

from analyzer import analyze, build_analyzer, utf16_offsets
from recognizers import verhoeff_valid

ENGINE = build_analyzer()


def types_in(text: str) -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for f in analyze(ENGINE, text):
        found.setdefault(f["type"], set()).add(text[f["start"]:f["end"]])
    return found


class Offsets(unittest.TestCase):
    def test_offsets_count_utf16_units_as_javascript_does(self) -> None:
        self.assertEqual(utf16_offsets("a\U0001F64Fb"), [0, 1, 3, 4])

    def test_a_finding_after_an_emoji_lines_up_in_javascript_units(self) -> None:
        text = "Thanks \U0001F64F PAN ABCPK1234F"
        units = text.encode("utf-16-le")
        pans = [f for f in analyze(ENGINE, text) if f["type"] == "IN_PAN"]
        self.assertEqual(len(pans), 1)
        found = units[pans[0]["start"] * 2:pans[0]["end"] * 2].decode("utf-16-le")
        self.assertEqual(found, "ABCPK1234F")

    def test_aadhaar_with_dots(self) -> None:
        found = {f["type"] for f in analyze(ENGINE, "Aadhaar 2345.6789.0124 on file")}
        self.assertIn("IN_AADHAAR", found)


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

    def test_model_detected_organisations_reach_the_encoder(self) -> None:
        found = types_in("We met with Acme Corp in Bengaluru.")
        self.assertIn("ORGANIZATION", found)

    def test_company_pattern_does_not_backtrack_on_repeated_dots(self) -> None:
        import time
        from recognizers import indian_recognizers
        org_rec = next(r for r in indian_recognizers() if "ORGANIZATION" in r.supported_entities)
        t0 = time.monotonic()
        self.assertEqual(org_rec.analyze("A." * 24576, entities=["ORGANIZATION"]), [])
        self.assertLess(time.monotonic() - t0, 1.0)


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
        self.assertIn("IN_PAN", [f["type"] for f in body["findings"]])

    def test_refuses_bad_and_oversized_requests(self) -> None:
        self.assertEqual(self.post(b"{not json")[0], 400)
        self.assertEqual(self.post(json.dumps({"text": 5}).encode())[0], 400)
        self.assertEqual(self.post(json.dumps({"text": "x" * 70000}).encode())[0], 413)

    def test_a_non_numeric_content_length_is_a_400(self) -> None:
        import http.client
        host, port = self.server.server_address[:2]
        conn = http.client.HTTPConnection(host, port, timeout=10)
        conn.putrequest("POST", "/analyze")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Content-Length", "lots")
        conn.endheaders()
        self.assertEqual(conn.getresponse().status, 400)
        conn.close()

    def test_health(self) -> None:
        with urllib.request.urlopen(f"{self.base}/health") as response:
            self.assertEqual(json.load(response), {"ok": True})


class HipaaSafeHarbor18(unittest.TestCase):
    """Covers all 18 HIPAA Safe Harbor identifiers (45 CFR §164.514(b)(2)) + Indian ABHA/PIN.
    100% synthetic values only."""

    def test_indian_abha_and_pincode(self) -> None:
        found = types_in("ABHA 14-5678-9012-3456, PIN code: 560001.")
        self.assertIn("IN_ABHA", found)
        self.assertIn("IN_PINCODE", found)

    def test_all_18_hipaa_safe_harbor_identifiers(self) -> None:
        cases = [
            # 1. Names
            ("1_name", "Patient Dr. Meera Nair reported chest discomfort.", {"PERSON"}),
            # 2. Geographic subdivisions smaller than a State (street, city, ZIP, PIN)
            ("2_geo_street", "Lives at 42 Lotus Nagar in Bengaluru, ZIP: 94107, PIN: 560034.",
             {"HIPAA_STREET_ADDRESS", "LOCATION", "HIPAA_ZIP_CODE", "IN_PINCODE"}),
            # 3. Dates & ages over 89
            ("3_dates_age89", "Admitted on 14 March 2026; patient is 92 years old.",
             {"DATE_TIME", "HIPAA_AGE_OVER_89"}),
            # 4. Telephone numbers
            ("4_phone", "Call +91 98765 43210 for lab pickup.", {"IN_PHONE"}),
            # 5. Fax numbers
            ("5_fax", "Send referral to Fax: +1-555-234-5678 today.", {"HIPAA_FAX"}),
            # 6. Email addresses
            ("6_email", "Reply to owner@example.test with results.", {"EMAIL_ADDRESS"}),
            # 7. SSN
            ("7_ssn", "SSN 123-45-6789 on intake sheet.", {"HIPAA_SSN"}),
            # 8. Medical record numbers
            ("8_mrn", "Chart MRN: MRN-884120 and UHID: UHID/2026/0091.", {"HIPAA_MRN"}),
            # 9. Health plan beneficiary numbers
            ("9_health_plan", "Insurance Policy ID: POL-99887766.", {"HIPAA_HEALTH_PLAN_ID"}),
            # 10. Account numbers
            ("10_account", "Bank a/c 123456789012 for reimbursement.", {"IN_BANK_ACCOUNT"}),
            # 11. Certificate/license numbers
            ("11_license", "Clinician License No: MCI-445566.", {"HIPAA_LICENSE_NUMBER"}),
            # 12. Vehicle identifiers & license plates
            ("12_vehicle", "Vehicle VIN: 1HGCM82633A004352 plate KA-01-AB-1234.", {"HIPAA_VEHICLE_ID"}),
            # 13. Device identifiers & serial numbers
            ("13_device", "Pacemaker Serial No: SN-DEV-778899.", {"HIPAA_DEVICE_ID"}),
            # 14. Web URLs
            ("14_url", "Portal at https://clinic.example.test/chart/42.", {"URL"}),
            # 15. IP addresses
            ("15_ip", "Submitted from IP 192.0.2.45.", {"IP_ADDRESS"}),
            # 16. Biometric identifiers
            ("16_biometric", "Biometric template: BIO_FP_998122.", {"HIPAA_BIOMETRIC_ID"}),
            # 17. Full-face photographic images
            ("17_photo", "Attached full-face photo: patient_face_01.jpg.", {"HIPAA_PHOTO_REF"}),
            # 18. Any other unique identifying number/code
            ("18_unique_id", "Study Subject ID: SUBJ-2026-4471.", {"HIPAA_UNIQUE_ID"}),
        ]
        for label, sample, expected_types in cases:
            with self.subTest(identifier=label):
                found = types_in(sample)
                for expected in expected_types:
                    self.assertIn(expected, found, f"{label}: expected {expected} in {found}")

    def test_vehicle_case_insensitive_and_ipv6(self) -> None:
        self.assertIn("HIPAA_VEHICLE_ID", types_in("Back pain; VIN: 1HGBH41JXMN1091A6"))
        self.assertIn("HIPAA_VEHICLE_ID", types_in("Back pain driving ka-01-ab-1234"))
        self.assertIn("IP_ADDRESS", types_in("Fever 101 F from 2001:db8:85a3::8a2e:370:7334"))


if __name__ == "__main__":
    unittest.main()

