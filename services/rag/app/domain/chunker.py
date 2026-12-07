"""Clause-aware chunker (04 §6.1 step 1). Pure: text in, chunks out.

A chunk never crosses a heading; lists and tables stay together; chunk text starts with its heading path; limit
250 words per chunk (a long section is split on blank lines, then lines, then sentences).
"""

import re
from dataclasses import dataclass

from app.domain.text import word_count

MAX_WORDS = 250

_MD = re.compile(r"^(#{1,4})\s+(.+?)\s*#*\s*$")
_SECTION = re.compile(r"^Section\s+(\d+(?:\.\d+)*)[.:)]?\s+\S.*$", re.IGNORECASE)
_DOTTED = re.compile(r"^(\d+(?:\.\d+)+)[.)]?\s+([A-Z]\S.{0,78})$")  # 4.2 Wear and tear
_NUMBERED = re.compile(r"^\d+[.)]\s+([A-Z]\S.{0,58})$")  # 4. Exclusions (only when set apart by blank lines)
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")


@dataclass(frozen=True)
class RawChunk:
    section: str
    text: str  # heading path + body


def _heading(line: str, prev_blank: bool, next_blank: bool) -> tuple[int, str] | None:
    s = line.strip()
    if not s:
        return None
    if m := _MD.match(s):
        return len(m.group(1)), m.group(2).strip()
    if m := _SECTION.match(s):
        return m.group(1).count(".") + 1, s
    if (m := _DOTTED.match(s)) and not s.endswith((".", ";", ",", ":")):
        return m.group(1).count(".") + 1, s
    if prev_blank and next_blank and _NUMBERED.match(s) and not s.endswith((".", ";", ",", ":")):
        return 1, s
    return None


def _sections(content: str, title: str) -> list[tuple[str, list[str]]]:
    """[(heading path, body lines)] in document order. Text before any heading belongs to the document title."""
    lines = content.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    stack: list[tuple[int, str]] = []
    out: list[tuple[str, list[str]]] = [(title, [])]
    for i, line in enumerate(lines):
        prev_blank = i == 0 or not lines[i - 1].strip()
        next_blank = i == len(lines) - 1 or not lines[i + 1].strip()
        h = _heading(line, prev_blank, next_blank)
        if h:
            level, text = h
            while stack and stack[-1][0] >= level:
                stack.pop()
            stack.append((level, text))
            out.append((" > ".join(t for _, t in stack), []))
        else:
            out[-1][1].append(line)
    return out


def _split_sentences(line: str) -> list[str]:
    out: list[str] = []
    cur: list[str] = []
    n = 0
    for sentence in _SENTENCE_END.split(line):
        w = word_count(sentence)
        if w > MAX_WORDS:  # one endless sentence: hard cut on words
            words = sentence.split()
            if cur:
                out.append(" ".join(cur))
                cur, n = [], 0
            out.extend(" ".join(words[i : i + MAX_WORDS]) for i in range(0, len(words), MAX_WORDS))
            continue
        if n + w > MAX_WORDS and cur:
            out.append(" ".join(cur))
            cur, n = [], 0
        cur.append(sentence)
        n += w
    if cur:
        out.append(" ".join(cur))
    return out


def _units(block: list[str]) -> list[str]:
    """One blank-line-separated block as pieces of <= MAX_WORDS (lists/tables stay whole when they fit)."""
    text = "\n".join(block)
    if word_count(text) <= MAX_WORDS:
        return [text]
    out: list[str] = []
    cur: list[str] = []
    n = 0
    for line in block:
        w = word_count(line)
        if w > MAX_WORDS:
            if cur:
                out.append("\n".join(cur))
                cur, n = [], 0
            out.extend(_split_sentences(line))
            continue
        if n + w > MAX_WORDS and cur:
            out.append("\n".join(cur))
            cur, n = [], 0
        cur.append(line)
        n += w
    if cur:
        out.append("\n".join(cur))
    return out


def chunk_document(title: str, content: str) -> list[RawChunk]:
    chunks: list[RawChunk] = []
    for section, body in _sections(content, title):
        blocks: list[list[str]] = []
        cur: list[str] = []
        for line in body:
            if line.strip():
                cur.append(line.rstrip())
            elif cur:
                blocks.append(cur)
                cur = []
        if cur:
            blocks.append(cur)
        pieces = [u for b in blocks for u in _units(b)]
        packed: list[str] = []
        acc: list[str] = []
        n = 0
        for piece in pieces:
            w = word_count(piece)
            if n + w > MAX_WORDS and acc:
                packed.append("\n\n".join(acc))
                acc, n = [], 0
            acc.append(piece)
            n += w
        if acc:
            packed.append("\n\n".join(acc))
        chunks.extend(RawChunk(section, f"{section}\n{body_text}") for body_text in packed)
    return chunks
