"""Reading amounts, dates and keywords out of a client's own words (04 §10.8, §10.9). Pure.

These readers are also the check on the model: an amount or date the model extracts is kept only when the reader
found the same value in the message, so the model can never invent a number the client did not write.
"""

import re
from dataclasses import dataclass
from datetime import date, timedelta

_UNITS = {"lakh": 100_000, "lakhs": 100_000, "lac": 100_000, "lacs": 100_000, "crore": 10_000_000,
          "crores": 10_000_000, "cr": 10_000_000, "k": 1_000}  # fmt: skip
_AMOUNT_RE = re.compile(
    r"(?P<cur>₹|\brs\.?|\binr)?\s?(?P<num>\d[\d,]*(?:\.\d+)?)\s*(?P<unit>lakhs?|lacs?|crores?|cr|k)?(?![a-z])",
    re.IGNORECASE,
)
_ISO_DATE_RE = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_DMY_DATE_RE = re.compile(r"\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b")
_NUMBER_RE = re.compile(r"\b(?:POL|CLM|INV|PAY)-[0-9A-F]{8}\b", re.IGNORECASE)


@dataclass(frozen=True)
class Amount:
    value: int
    start: int
    end: int


def _blank(text: str, pattern: re.Pattern[str]) -> str:
    return pattern.sub(lambda m: " " * len(m.group(0)), text)


def read_amounts(text: str) -> list[Amount]:
    """Every rupee amount in the text, in order. Dates and display numbers are never amounts; a bare number counts
    only from 1,000 up and never as a year (1900..2100)."""
    clean = _blank(_blank(_blank(text, _ISO_DATE_RE), _DMY_DATE_RE), _NUMBER_RE)
    out: list[Amount] = []
    for m in _AMOUNT_RE.finditer(clean):
        raw = m.group("num").rstrip(",")
        unit = (m.group("unit") or "").lower()
        try:
            number = float(raw.replace(",", ""))
        except ValueError:
            continue
        if unit:
            value = int(round(number * _UNITS[unit]))
        else:
            value = int(number)
            if not m.group("cur") and (value < 1_000 or ("," not in raw and 1900 <= value <= 2100)):
                continue
        if value >= 1:
            out.append(Amount(value, m.start(), m.end()))
    return out


def amount_values(text: str) -> set[int]:
    return {a.value for a in read_amounts(text)}


def _valid(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def read_dates(text: str, today: date) -> list[date]:
    """Explicit dates in text order (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY), then relative days."""
    found: list[tuple[int, date]] = []
    for m in _ISO_DATE_RE.finditer(text):
        d = _valid(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if d:
            found.append((m.start(), d))
    for m in _DMY_DATE_RE.finditer(text):
        d = _valid(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        if d:
            found.append((m.start(), d))
    out = [d for _, d in sorted(found, key=lambda x: x[0])]
    lower = text.lower()
    if "day before yesterday" in lower:
        out.append(today - timedelta(days=2))
    elif "yesterday" in lower:
        out.append(today - timedelta(days=1))
    if re.search(r"\btoday\b", lower):
        out.append(today)
    return out


CLAIM_TYPE_WORDS: list[tuple[str, re.Pattern[str]]] = [
    ("THEFT", re.compile(r"stolen|theft|burglar|robbed|snatch")),
    ("MEDICAL", re.compile(r"hospital|surgery|doctor|medical|treatment|admitted|fever|injur")),
    ("ACCIDENT", re.compile(r"accident|collision|crash|hit |rear-ended|skidded")),
    ("DAMAGE", re.compile(r"damage|flood|fire|broken|leak|storm|crack")),
]
PRODUCT_WORDS: list[tuple[str, re.Pattern[str]]] = [
    ("AUTO", re.compile(r"\b(?:car|bike|vehicle|scooter|motor)\b")),
    ("HEALTH", re.compile(r"\b(?:hospital|health|medical|surgery)\b")),
    ("HOME", re.compile(r"\b(?:house|home|flat|apartment|roof)\b")),
]


def claim_type_of(text: str) -> str | None:
    lower = text.lower()
    return next((kind for kind, pattern in CLAIM_TYPE_WORDS if pattern.search(lower)), None)


def product_of(text: str) -> str | None:
    lower = text.lower()
    return next((kind for kind, pattern in PRODUCT_WORDS if pattern.search(lower)), None)
