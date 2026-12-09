"""PII redaction (04 §6.8): the first step of every query. Pure: text in, (clean text, kinds removed) out.

The cleaned question is the only text that is embedded, sent to Foundry, matched, or stored in the audit event.
"""

import re

# Applied in this order. A 12-digit number is an Aadhaar (not a phone), 13-19 digits a card.
_PATTERNS: list[tuple[str, str, re.Pattern[str]]] = [
    ("EMAIL", "[EMAIL]", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("CARD", "[CARD]", re.compile(r"(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)")),
    ("AADHAAR", "[AADHAAR]", re.compile(r"(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)")),
    ("PAN", "[PAN]", re.compile(r"(?<![A-Za-z0-9])[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])")),
    ("PHONE", "[PHONE]", re.compile(r"(?<!\d)(?:\+?91[ -]?|0)?[6-9]\d{9}(?!\d)")),
]


def redact(text: str) -> tuple[str, list[str]]:
    kinds: list[str] = []
    for kind, token, pattern in _PATTERNS:
        text, n = pattern.subn(token, text)
        if n:
            kinds.append(kind)
    return text, kinds
