"""NamBox's own Indian ID detectors for Presidio (decision 135).

Each finds one kind of number in free text. Where the number has a check digit
(Aadhaar), the check is applied, so a random 12-digit run is not reported as an
Aadhaar number. Everything here is plain pattern code: no model, no network.
"""

import re

from presidio_analyzer import Pattern, PatternRecognizer

# Presidio matches without regard to case by default; company names need capitals to be found.
CASE_SENSITIVE = re.DOTALL | re.MULTILINE

# Verhoeff tables, used by Aadhaar's last digit.
_D = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
    [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
    [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
    [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
]
_P = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
]


def verhoeff_valid(digits: str) -> bool:
    check = 0
    for i, ch in enumerate(reversed(digits)):
        check = _D[check][_P[i % 8][int(ch)]]
    return check == 0


class AadhaarRecognizer(PatternRecognizer):
    """12 digits, optionally in groups of four, not starting with 0 or 1, with a valid check digit."""

    def __init__(self) -> None:
        super().__init__(
            supported_entity="IN_AADHAAR",
            patterns=[Pattern("aadhaar", r"\b[2-9]\d{3}[ .-]?\d{4}[ .-]?\d{4}\b", 0.6)],
            context=["aadhaar", "aadhar", "uid", "uidai"],
        )

    def validate_result(self, pattern_text: str) -> bool:
        digits = "".join(ch for ch in pattern_text if ch.isdigit())
        return len(digits) == 12 and verhoeff_valid(digits)


def indian_recognizers() -> list[PatternRecognizer]:
    return [
        AadhaarRecognizer(),
        PatternRecognizer(
            supported_entity="IN_PAN",
            patterns=[Pattern("pan", r"\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b", 0.7)],
            context=["pan", "permanent account"],
        ),
        PatternRecognizer(
            supported_entity="IN_GSTIN",
            patterns=[Pattern("gstin", r"\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b", 0.8)],
            context=["gst", "gstin"],
        ),
        PatternRecognizer(
            supported_entity="IN_PHONE",
            patterns=[Pattern("mobile", r"(?<!\d)(?:\+91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?!\d)", 0.6)],
            context=["phone", "mobile", "call", "whatsapp", "tel", "contact"],
        ),
        PatternRecognizer(
            supported_entity="IN_BANK_ACCOUNT",
            # Any long digit run is reported: dropping an order number by mistake is harmless.
            patterns=[Pattern("account", r"\b\d{9,18}\b", 0.4)],
            context=["account", "a/c", "acct", "acc no", "savings", "current account"],
        ),
        PatternRecognizer(
            # The small spaCy model misses most Indian company names; their legal suffix gives
            # them away. One to four capitalised words before the suffix.
            supported_entity="ORGANIZATION",
            patterns=[Pattern(
                "company",
                r"(?<![\w&.'-])(?:[A-Z][\w&.'-]*\s+){1,4}(?:Pvt\.?\s+Ltd\.?|Private\s+Limited|Ltd\.?|Limited|LLP|Inc\.?"
                r"|Bank|Hospitals?|Clinic|Traders|Enterprises|Industries|Associates|& Co\.?)(?!\w)",
                0.6,
            )],
            global_regex_flags=CASE_SENSITIVE,
        ),
        PatternRecognizer(
            supported_entity="IN_IFSC",
            patterns=[Pattern("ifsc", r"\b[A-Z]{4}0[A-Z0-9]{6}\b", 0.7)],
            context=["ifsc", "branch"],
        ),
        PatternRecognizer(
            # 14-digit Ayushman Bharat Health Account (ABHA) number: NN-NNNN-NNNN-NNNN
            supported_entity="IN_ABHA",
            patterns=[Pattern("abha", r"\b\d{2}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b", 0.65)],
            context=["abha", "health id", "ayushman", "ndhm", "abdm"],
        ),
        PatternRecognizer(
            # Indian 6-digit postal PIN code (HIPAA #2 geographic subdivision smaller than a state)
            supported_entity="IN_PINCODE",
            patterns=[Pattern("pincode", r"\b(?:pin\s*(?:code)?\s*[:\-]?\s*)[1-9]\d{5}\b", 0.75)],
            context=["pin", "pincode", "postal", "address"],
        ),
    ]


def hipaa_recognizers() -> list[PatternRecognizer]:
    """Recognizers completing coverage of all 18 HIPAA Safe Harbor identifiers
    (45 CFR §164.514(b)(2)) alongside spaCy NER and Presidio built-ins."""
    return [
        # #2 Geographic subdivisions smaller than a state (street address, US ZIP)
        PatternRecognizer(
            supported_entity="HIPAA_STREET_ADDRESS",
            patterns=[Pattern(
                "street_address",
                r"\b\d{1,5}\s+[A-Za-z0-9.'-]{2,25}(?:\s+[A-Za-z0-9.'-]{2,25}){0,3}\s+"
                r"(?:Road|Rd\.?|Street|St\.?|Avenue|Ave\.?|Lane|Ln\.?|Drive|Dr\.?|Boulevard|Blvd\.?"
                r"|Nagar|Colony|Layout|Sector|Cross|Main)\b",
                0.7,
            )],
            context=["address", "residence", "residing", "street", "road"],
        ),
        PatternRecognizer(
            supported_entity="HIPAA_ZIP_CODE",
            patterns=[Pattern("zip_code", r"\b(?:zip(?:\s+code)?\s*[:\-]?\s*)\d{5}(?:-\d{4})?\b", 0.75)],
            context=["zip", "postal", "address"],
        ),
        # #3 Ages over 89 (HIPAA Safe Harbor requires aggregating ages > 89 into 90+)
        PatternRecognizer(
            supported_entity="HIPAA_AGE_OVER_89",
            patterns=[Pattern(
                "age_over_89",
                r"\b(?:9\d|1[0-2]\d)\s*(?:-|\s)?(?:years?\s+old|yrs?\s+old|y/o|yo|years?-old|yrs?-old)\b"
                r"|\bage\s*[:\-]?\s*(?:9\d|1[0-2]\d)\b",
                0.8,
            )],
            context=["age", "patient", "elderly", "born"],
        ),
        # #5 Fax numbers
        PatternRecognizer(
            supported_entity="HIPAA_FAX",
            patterns=[Pattern(
                "fax",
                r"\bfax\s*(?:no\.?|number|#|:|-)?\s*(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}\b",
                0.85,
            )],
            context=["fax", "facsimile"],
        ),
        # #6 Email addresses (supplements built-in TLD check so internal/reserved TLDs are also caught)
        PatternRecognizer(
            supported_entity="EMAIL_ADDRESS",
            patterns=[Pattern("email_any_tld", r"\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b", 0.75)],
            context=["email", "mail", "contact", "reply"],
        ),
        # #14 Web URLs (supplements built-in TLD check so internal/reserved TLDs are also caught)
        PatternRecognizer(
            supported_entity="URL",
            patterns=[Pattern("url_any_tld", r"\bhttps?://[A-Za-z0-9.-]+(?::\d+)?(?:/[^\s<>\"']*)?", 0.75)],
            context=["url", "link", "portal", "website"],
        ),
        # #7 US Social Security numbers
        PatternRecognizer(
            supported_entity="HIPAA_SSN",
            patterns=[Pattern("ssn", r"\b(?!000|666|9\d{2})\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}\b", 0.8)],
            context=["ssn", "social security", "ss#"],
        ),
        # #8 Medical record numbers (MRN, UHID, IP/OP/Patient ID)
        PatternRecognizer(
            supported_entity="HIPAA_MRN",
            patterns=[Pattern(
                "mrn",
                r"\b(?:mrn|uhid|patient[\s_-]*id|hospital[\s_-]*no\.?|ip[\s_-]*no\.?|op[\s_-]*no\.?|cr[\s_-]*no\.?)"
                r"\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/-]{2,20}\b",
                0.85,
            )],
            context=["mrn", "uhid", "medical record", "patient", "hospital", "chart"],
        ),
        # #9 Health plan beneficiary numbers
        PatternRecognizer(
            supported_entity="HIPAA_HEALTH_PLAN_ID",
            patterns=[Pattern(
                "health_plan_id",
                r"\b(?:policy|member|beneficiary|subscriber|insurance|tpa|health\s+plan)"
                r"\s*(?:id|no\.?|number|#)\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/-]{3,24}\b",
                0.85,
            )],
            context=["insurance", "health plan", "policy", "beneficiary", "tpa", "claim"],
        ),
        # #11 Certificate / license numbers
        PatternRecognizer(
            supported_entity="HIPAA_LICENSE_NUMBER",
            patterns=[Pattern(
                "license_number",
                r"\b(?:licen[cs]e|certificate|mci|nmc|dea|driver'?s?\s+licen[cs]e|dl|reg(?:istration)?)"
                r"\s*(?:no\.?|number|id|#)\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/-]{3,20}\b",
                0.8,
            )],
            context=["license", "licence", "certificate", "registration", "mci", "nmc", "dea"],
        ),
        # #12 Vehicle identifiers, VINs, and license plates (incl. Indian plates, case-insensitive)
        PatternRecognizer(
            supported_entity="HIPAA_VEHICLE_ID",
            patterns=[
                Pattern("vin", r"\bvin\s*[:#\-]?\s*[a-hj-npr-z0-9]{17}\b", 0.85),
                Pattern("in_plate", r"\b[a-z]{2}[- ]?\d{2}[- ]?[a-z]{1,2}[- ]?\d{4}\b", 0.7),
            ],
            context=["vin", "vehicle", "plate", "car", "registration"],
        ),
        # #15 IPv6 addresses (supplements built-in IPv4 recognizer)
        PatternRecognizer(
            supported_entity="IP_ADDRESS",
            patterns=[Pattern(
                "ipv6",
                r"\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{0,4}(?::[0-9a-f]{1,4}){0,5}\b",
                0.8,
            )],
            context=["ip", "ipv6", "address", "host"],
        ),
        # #13 Device identifiers and serial numbers (UDI, IMEI, implant serial)
        PatternRecognizer(
            supported_entity="HIPAA_DEVICE_ID",
            patterns=[Pattern(
                "device_id",
                r"\b(?:udi|imei|device[\s_-]*id|serial[\s_-]*(?:no\.?|number)|implant[\s_-]*(?:id|serial))"
                r"\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9()/-]{4,28}\b",
                0.85,
            )],
            context=["device", "serial", "imei", "udi", "implant", "pacemaker", "pump"],
        ),
        # #16 Biometric identifiers (fingerprints, voiceprints, iris/retina templates)
        PatternRecognizer(
            supported_entity="HIPAA_BIOMETRIC_ID",
            patterns=[Pattern(
                "biometric_id",
                r"\b(?:fingerprint|voiceprint|voice[\s_-]*print|iris[\s_-]*scan|retina[\s_-]*scan|biometric)"
                r"\s*(?:id|hash|template|ref(?:erence)?|no\.?|#)?\s*[:#\-]?\s*[A-Za-z0-9_-]{4,32}\b",
                0.8,
            )],
            context=["biometric", "fingerprint", "voiceprint", "iris", "retina"],
        ),
        # #17 Full-face photographic images and comparable images
        PatternRecognizer(
            supported_entity="HIPAA_PHOTO_REF",
            patterns=[Pattern(
                "photo_ref",
                r"\b(?:full[\s_-]*face[\s_-]*photo(?:graph)?|facial[\s_-]*photo|patient[\s_-]*photo|headshot|portrait)"
                r"(?:\s*[:#\-]?\s*[A-Za-z0-9._-]{2,40})?\b",
                0.75,
            )],
            context=["photo", "photograph", "image", "face", "portrait", "headshot"],
        ),
        # #18 Any other unique identifying number, characteristic, or code
        PatternRecognizer(
            supported_entity="HIPAA_UNIQUE_ID",
            patterns=[Pattern(
                "unique_id",
                r"\b(?:case|study|subject|sample|specimen|barcode|token|participant)"
                r"\s*(?:id|code|no\.?|number|#)\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/_-]{2,24}\b",
                0.8,
            )],
            context=["case", "study", "subject", "specimen", "barcode", "unique"],
        ),
    ]

