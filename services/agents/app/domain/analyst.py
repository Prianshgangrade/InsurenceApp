"""The security analyst's suggestion for one person (04 §10.12). Pure. It reads incident metadata only (sources,
patterns, times) and never the snippet: that text is attacker-written by definition."""

from datetime import datetime, timedelta
from typing import Any

WEIGHTS = {
    "IGNORE_INSTRUCTIONS": 25, "ROLE_OVERRIDE": 25, "VERDICT_FORCING": 25, "PROMPT_PROBE": 20,
    "JAILBREAK_PHRASE": 20, "TAG_BREAKOUT": 10, "CHAT_MARKUP": 10,
}  # fmt: skip
PATTERN_LABEL = {
    "IGNORE_INSTRUCTIONS": "telling the AI to ignore its rules", "ROLE_OVERRIDE": "trying to change the AI's role",
    "PROMPT_PROBE": "asking for the AI's hidden prompt", "VERDICT_FORCING": "trying to dictate a verdict",
    "TAG_BREAKOUT": "fake prompt tags", "CHAT_MARKUP": "chat-format markers", "JAILBREAK_PHRASE": "jailbreak wording",
}  # fmt: skip
SOURCE_LABEL = {
    "ASSISTANT_QUESTION": "assistant question", "CLAIM_DESCRIPTION": "claim description",
    "CLAIM_DOCUMENT": "claim document", "AGENT_MESSAGE": "agent message",
}  # fmt: skip
BAN_SCORE = 60
BAN_COUNT = 3
BURST = timedelta(hours=24)


def _ts(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _burst(times: list[datetime]) -> int:
    """The most incidents within any 24-hour window."""
    times = sorted(times)
    best, lo = 0, 0
    for hi, t in enumerate(times):
        while t - times[lo] > BURST:
            lo += 1
        best = max(best, hi - lo + 1)
    return best


def suggest(user_id: str, incidents: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not incidents:
        return None
    sources = list(dict.fromkeys(i["source"] for i in incidents))
    patterns = list(dict.fromkeys(p for i in incidents for p in i["patterns"]))
    burst = _burst([_ts(i["created_at"]) for i in incidents])
    score = sum(max((WEIGHTS.get(p, 0) for p in i["patterns"]), default=0) for i in incidents)
    score += 10 * (len(sources) - 1)
    score += 10 if burst >= 3 else 0
    score = min(100, score)
    n = len(incidents)
    if score >= BAN_SCORE or n >= BAN_COUNT:
        suggestion = "SUGGEST_BAN"
    elif n == 1 and all(WEIGHTS.get(p, 0) == 10 for p in incidents[0]["patterns"]):
        suggestion = "LIKELY_FALSE_ALARM"
    else:
        suggestion = "WATCH"
    reasons = [
        f"{n} open incident{'s' if n != 1 else ''}.",
        f"Seen in: {', '.join(SOURCE_LABEL.get(s, s) for s in sources)}.",
        f"Patterns: {', '.join(PATTERN_LABEL.get(p, p) for p in patterns)}.",
    ]
    if burst >= 3:
        reasons.append(f"{burst} incidents within 24 hours.")
    if suggestion == "LIKELY_FALSE_ALARM":
        reasons.append("Only formatting markers were found; this may be harmless.")
    top = max(patterns, key=lambda p: WEIGHTS.get(p, 0))
    draft = None
    if suggestion == "SUGGEST_BAN":
        draft = (
            f"Repeated prompt-injection attempts: {n} open incidents "
            f"({', '.join(SOURCE_LABEL.get(s, s) for s in sources)}), including {PATTERN_LABEL.get(top, top)}."
        )[:300]
    times = sorted(i["created_at"] for i in incidents)
    return {
        "user_id": user_id, "suggestion": suggestion, "score": score, "open_incident_count": n,
        "sources": sources, "patterns": patterns, "first_incident_at": times[0], "last_incident_at": times[-1],
        "reasons": reasons, "draft_ban_reason": draft,
    }  # fmt: skip
