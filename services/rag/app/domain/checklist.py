"""Required-documents checklist (04 §6.9.2). Pure: wording chunks in, a list of RequiredDocument dicts out.

Extractive parse of a "Documents required" section is the primary source; a model may only fill in when that finds
nothing, and every item it proposes must quote the wording (`verify_quotes`). Nothing is ever invented."""

import hashlib
import re
from collections.abc import Iterable
from typing import Any

from app.domain.models import StoredChunk

CLAIM_TYPES = ("ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER")
MAX_ITEMS = 12
_BULLET = re.compile(r"^\s*[-*•]\s+(.+?)\s*$")
_HEADING_KEY = "documents required"


def _norm(text: str) -> str:
    return " ".join(text.lower().split())


def slugify(label: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:60].strip("-")


def _item(label: str, description: str | None) -> dict[str, Any] | None:
    label = label.strip().strip("*_` ").strip()
    code = slugify(label)
    if len(label) < 3 or not code:
        return None
    description = (description or "").strip()
    return {"code": code, "label": label[:120], "description": description[:300] or None}


def _scope(parts: list[str], at: int) -> str | None:
    """'ALL', a claim type, or None when the sub-heading names something else."""
    if len(parts) <= at + 1:
        return "ALL"  # bullets directly under the "Documents required" heading
    sub = _norm(parts[at + 1])
    if sub == "all claims":
        return "ALL"
    return sub.upper() if sub.upper() in CLAIM_TYPES else None


def parse_checklist(chunks: Iterable[StoredChunk], claim_type: str) -> list[dict[str, Any]]:
    """`All claims` items first, then the claim type's own, de-duplicated by code, at most 12."""
    common: list[dict[str, Any]] = []
    own: list[dict[str, Any]] = []
    for chunk in chunks:
        parts = [p.strip() for p in chunk.section.split(" > ")]
        at = next((i for i, p in enumerate(parts) if _HEADING_KEY in p.lower()), None)
        if at is None:
            continue
        scope = _scope(parts, at)
        if scope not in ("ALL", claim_type):
            continue
        body = chunk.text.split("\n", 1)[1] if "\n" in chunk.text else ""
        for line in body.splitlines():
            if not (m := _BULLET.match(line)):
                continue
            label, _, description = m.group(1).partition(":")
            if item := _item(label, description):
                (common if scope == "ALL" else own).append(item)
    seen: set[str] = set()
    items: list[dict[str, Any]] = []
    for item in [*common, *own]:
        if item["code"] not in seen:
            seen.add(item["code"])
            items.append(item)
    return items[:MAX_ITEMS]


def verify_quotes(raw_items: Any, wording_texts: list[str]) -> list[dict[str, Any]]:
    """Model fallback guard: keep only items whose verbatim `quote` occurs in the wording (case/space-insensitive)."""
    if not isinstance(raw_items, list):
        return []
    haystack = _norm(" ".join(wording_texts))
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_items:
        if not isinstance(raw, dict) or not isinstance(raw.get("label"), str) or not isinstance(raw.get("quote"), str):
            continue
        quote = _norm(raw["quote"])
        description = raw.get("description")
        item = _item(raw["label"], description if isinstance(description, str) else None)
        if item and len(quote) >= 5 and quote in haystack and item["code"] not in seen:
            seen.add(item["code"])
            items.append(item)
    return items[:MAX_ITEMS]


def wording_signature(document_ids: Iterable[str]) -> str:
    """Identifies the applicable wording versions; the checklist cache key (03 §7 `claim_checklists`)."""
    return hashlib.sha256("|".join(sorted(document_ids)).encode()).hexdigest()
