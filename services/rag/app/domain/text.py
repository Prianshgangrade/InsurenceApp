"""Text processing shared by ingestion and querying (04 §6.1 step 3): lexical terms and the dense stand-in embedding.

Both are deterministic (no model download, no randomness): `hash()` is salted per process, so blake2b is used.
"""

import hashlib
import math
import re

DIM = 256
_WORD_RE = re.compile(r"[a-z0-9]+")
STOP_WORDS = frozenset(
    [
        "a",
        "about",
        "above",
        "after",
        "again",
        "all",
        "also",
        "am",
        "an",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "because",
        "been",
        "before",
        "being",
        "below",
        "between",
        "both",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "doing",
        "down",
        "during",
        "each",
        "few",
        "for",
        "from",
        "further",
        "had",
        "has",
        "have",
        "having",
        "he",
        "her",
        "here",
        "hers",
        "him",
        "his",
        "how",
        "i",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "itself",
        "just",
        "me",
        "more",
        "most",
        "my",
        "no",
        "nor",
        "not",
        "of",
        "off",
        "on",
        "once",
        "only",
        "or",
        "other",
        "our",
        "out",
        "over",
        "own",
        "same",
        "she",
        "should",
        "so",
        "some",
        "such",
        "than",
        "that",
        "the",
        "their",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "through",
        "to",
        "too",
        "under",
        "until",
        "up",
        "very",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "while",
        "who",
        "whom",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
        "yours",
    ]
)


def stem(word: str) -> str:
    """Light suffix stripping: ies->y, ing, ed, s (not ss)."""
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 5 and word.endswith("ing"):
        return word[:-3]
    if len(word) > 4 and word.endswith("ed"):
        return word[:-2]
    if len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word


def terms(text: str) -> list[str]:
    """Lower-cased alphanumeric terms, stop words removed, stemmed, order preserved."""
    return [stem(w) for w in _WORD_RE.findall(text.lower()) if w not in STOP_WORDS]


def bigrams(tokens: list[str]) -> list[str]:
    return [f"{a} {b}" for a, b in zip(tokens, tokens[1:], strict=False)]


def _bucket(feature: str) -> tuple[int, float]:
    digest = hashlib.blake2b(feature.encode(), digest_size=8).digest()
    n = int.from_bytes(digest, "big")
    return n % DIM, 1.0 if (n >> 63) & 1 else -1.0


def embed(text: str) -> list[float]:
    """256-dim signed hashing of unigrams + bigrams, L2-normalised. A lexical stand-in for an embedding model."""
    tokens = terms(text)
    vec = [0.0] * DIM
    for feature in tokens + bigrams(tokens):
        idx, sign = _bucket(feature)
        vec[idx] += sign
    norm = math.sqrt(sum(v * v for v in vec))
    return [v / norm for v in vec] if norm else vec


def cosine(a: list[float], b: list[float]) -> float:
    """Dot product of two L2-normalised vectors (0.0 when either is empty)."""
    return sum(x * y for x, y in zip(a, b, strict=False))


def word_count(text: str) -> int:
    return len(text.split())
