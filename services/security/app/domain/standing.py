"""Pure rules of the security service (04 §9): when an incident is a repeat, who ranks first, which ban transitions
are legal. No I/O here; the store and the handlers just apply these."""

from typing import Any

DEDUPED_SOURCES = frozenset({"CLAIM_DESCRIPTION", "CLAIM_DOCUMENT"})


def dedupe_key(
    user_id: str, source: str, claim_id: str | None, submission_id: str | None, requirement_code: str | None
) -> tuple[str, str, str | None, str | None, str | None] | None:
    """02 §10 "Repeats": CLAIM_DESCRIPTION / CLAIM_DOCUMENT incidents are unique per this key; an assistant question
    is never merged with another (None = no key)."""
    if source not in DEDUPED_SOURCES:
        return None
    return (user_id, source, claim_id, submission_id, requirement_code)


def next_status(current: str, action: str) -> str | None:
    """The only legal moves: ACTIVE --BAN--> BANNED, BANNED --UNBAN--> ACTIVE. None = 409 INVALID_STATE_TRANSITION."""
    if action == "BAN" and current == "ACTIVE":
        return "BANNED"
    if action == "UNBAN" and current == "BANNED":
        return "ACTIVE"
    return None


def rank_users(standings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Most open incidents first, then the latest incident first, then user id (so the order is deterministic)."""
    ranked = sorted(standings, key=lambda s: s["user_id"])
    ranked = sorted(ranked, key=lambda s: s["last_incident_at"] or "", reverse=True)
    return sorted(ranked, key=lambda s: -s["open_incident_count"])
