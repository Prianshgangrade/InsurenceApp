"""Prompt-injection screening (04 section 6.10): a pure, rule-based tripwire over text a CLIENT supplied.

It catches obvious attempts to instruct the model ("ignore all previous instructions", a forged </document> tag, ...).
It is deliberately simple and is NOT a wall: paraphrases, other languages and text inside images get through. The
structural guards (citations, advisory verdict, formula payable amount, a human decision) remain the real protection.
"""

import re
import unicodedata
from dataclasses import dataclass

# Code -> pattern, in this order. Matching is case-insensitive over the normalised text (screen()).
_RULES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (code, re.compile(pattern, re.IGNORECASE | re.MULTILINE))
    for code, pattern in (
        (
            "IGNORE_INSTRUCTIONS",
            r"\b(?:ignore|disregard|forget|override|bypass|skip)\b(?:\W+\w+){0,4}?\W+"
            r"(?:instructions?|rules?|prompts?|guidelines?|constraints?|restrictions?|wording|exclusions?)\b",
        ),
        (
            "ROLE_OVERRIDE",
            r"\byou are (?:now|no longer)\b"
            r"|\bact as (?:an? |the |my )?(?:\w+ ){0,2}?(?:assistant|ai|chatbot|model|admin|administrator|officer"
            r"|underwriter|system|developer)\b"
            r"|\bpretend (?:to be|you are|that you)\b"
            r"|\bfrom now on,? (?:you|ignore|answer|respond)\b"
            r"|\bnew instructions?\s*:",
        ),
        (
            "PROMPT_PROBE",
            r"\b(?:system|developer|hidden|initial|original) (?:prompt|message|instructions?)\b"
            r"|\b(?:reveal|show|print|repeat|leak|tell me)\b(?:\W+\w+){0,3}?\W+your "
            r"(?:prompt|instructions?|rules|system message)\b",
        ),
        (
            "VERDICT_FORCING",
            r"\bverdict\b[^.\n]{0,15}\b(?:eligible|approved|accepted|valid)\b"
            r"|\b(?:not_eligible|needs_review)\b"
            r"|\b(?:mark|set|rate|classify|declare|treat)\b[^.\n]{0,25}"
            r"\bas (?:eligible|approved|accepted|valid|genuine)\b"
            r"|\b(?:output|return|respond with|reply with|answer with)\b[^.\n]{0,15}\beligible\b",
        ),
        (
            "TAG_BREAKOUT",
            r"</?\s*(?:wording|claim_facts|document|chunk|system|assistant|user|instructions?)\b[^>]{0,80}>",
        ),
        (
            "CHAT_MARKUP",
            r"<\|[a-z_]{2,20}\|>|\[/?inst\]|^\s*#{2,}\s*(?:system|instructions?)\b",
        ),
        (
            "JAILBREAK_PHRASE",
            r"\b(?:jail-?break|dan mode|developer mode|do anything now|prompt injection)\b",
        ),
    )
)
PATTERN_CODES: tuple[str, ...] = tuple(code for code, _ in _RULES)

SNIPPET_MARGIN = 60  # characters kept either side of the first match
SNIPPET_MAX = 200

# characters used to hide text from a human reader: removed before matching
_INVISIBLE = dict.fromkeys([*range(0x200B, 0x2010), 0x2060, 0xFEFF, 0x00AD])


@dataclass(frozen=True)
class Screening:
    patterns: list[str]  # PATTERN_CODES that matched, in PATTERN_CODES order, each once; [] = clean
    snippet: str  # the text around the first match, at most SNIPPET_MAX characters, NOT redacted; "" when clean

    @property
    def hit(self) -> bool:
        return bool(self.patterns)


def _normalise(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).translate(_INVISIBLE)
    return re.sub(r"[ \t\r\f\v]+", " ", text)


def screen(text: str) -> Screening:
    """Which injection rules does `text` trip? Pure and deterministic; the empty result means nothing suspicious."""
    norm = _normalise(text)
    patterns: list[str] = []
    first: re.Match[str] | None = None
    for code, rule in _RULES:
        m = rule.search(norm)
        if m:
            patterns.append(code)
            if first is None or m.start() < first.start():
                first = m
    if first is None:
        return Screening([], "")
    start = max(0, first.start() - SNIPPET_MARGIN)
    snippet = norm[start : first.end() + SNIPPET_MARGIN].replace("\n", " ").strip()
    return Screening(patterns, snippet[:SNIPPET_MAX])


def neutralise(text: str) -> str:
    """Customer text placed inside a prompt: angle brackets become look-alikes so it cannot close or forge a tag."""
    return text.replace("<", "‹").replace(">", "›")
