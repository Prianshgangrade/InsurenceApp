"""The local rule-based planner (04 §10.2 step 3, planner `rules`): the first matching row picks one tool. Pure."""

import re
from typing import Any

_NUMBER = re.compile(r"\b(clm|pol|inv|pay)-[0-9a-f]{8}\b")
_BY_PREFIX = {"clm": "get_claim", "pol": "get_policy", "inv": "list_my_invoices", "pay": "list_my_payouts"}


def _has(text: str, *words: str) -> bool:
    return any(w in text for w in words)


def plan(message: str) -> tuple[str, dict[str, Any]]:
    """-> (tool name, arguments) for the redacted message."""
    text = message.lower()
    m = _NUMBER.search(text)
    if m:
        return _BY_PREFIX[m.group(1)], {"number": m.group(0).upper()}
    if re.search(r"\bclaims?\b", text) and not _has(text, "cover", "covered", "exclu"):
        return "list_my_claims", {}
    if _has(text, "invoice", "premium", "due", "bill"):
        return "list_my_invoices", {"status": "OPEN"}
    if _has(text, "payout", "reimburs", "money"):
        return "list_my_payouts", {}
    if _has(text, "my polic", "policies", "expir", "renew", "end date"):
        return "list_my_policies", {}
    return "ask_policy_documents", {"question": message}
