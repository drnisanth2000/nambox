"""Builds the analyzer once: spaCy's small English model for names and places,
plus NamBox's Indian ID detectors."""

from presidio_analyzer import AnalyzerEngine
from presidio_analyzer.nlp_engine import NlpEngineProvider

from recognizers import indian_recognizers

# What the encoder asks for. Anything else Presidio finds is not reported.
ENTITIES = [
    "PERSON", "ORGANIZATION", "LOCATION", "EMAIL_ADDRESS", "PHONE_NUMBER", "URL", "IP_ADDRESS",
    "DATE_TIME", "CREDIT_CARD", "IBAN_CODE",
    "IN_AADHAAR", "IN_PAN", "IN_GSTIN", "IN_PHONE", "IN_BANK_ACCOUNT", "IN_IFSC",
]

SCORE_THRESHOLD = 0.35


def build_analyzer() -> AnalyzerEngine:
    provider = NlpEngineProvider(nlp_configuration={
        "nlp_engine_name": "spacy",
        "models": [{"lang_code": "en", "model_name": "en_core_web_sm"}],
        # Presidio ignores spaCy's organisations by default; the encoder needs them coded.
        "ner_model_configuration": {
            "model_to_presidio_entity_mapping": {
                "PERSON": "PERSON", "PER": "PERSON", "ORG": "ORGANIZATION",
                "GPE": "LOCATION", "LOC": "LOCATION", "FAC": "LOCATION",
                "DATE": "DATE_TIME", "TIME": "DATE_TIME",
            },
            "labels_to_ignore": ["CARDINAL", "ORDINAL", "QUANTITY", "PERCENT", "MONEY", "NORP", "EVENT",
                                 "LAW", "LANGUAGE", "PRODUCT", "WORK_OF_ART"],
            "low_confidence_score_multiplier": 0.4,
            "low_score_entity_names": ["ORG", "ORGANIZATION"],
        },
    })
    engine = AnalyzerEngine(nlp_engine=provider.create_engine(), supported_languages=["en"])
    for recognizer in indian_recognizers():
        engine.registry.add_recognizer(recognizer)
    return engine


def analyze(engine: AnalyzerEngine, text: str) -> list[dict]:
    results = engine.analyze(text=text, language="en", entities=ENTITIES, score_threshold=SCORE_THRESHOLD)
    return sorted(
        ({"type": r.entity_type, "start": r.start, "end": r.end, "score": round(r.score, 2)} for r in results),
        key=lambda f: (f["start"], -f["end"]),
    )
