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
    ]
