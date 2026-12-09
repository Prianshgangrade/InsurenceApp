"""Tool results, the facts they establish, the fact guard and the deterministic renderer (04 §10.3, §10.4). Pure.

A tool result is what the model sees (`data`, a projection with display numbers and no ids) plus what the agent keeps
for itself: the number -> (kind, id) map for `references`, the document answer's citations.
"""

import re
from dataclasses import dataclass, field
from typing import Any

from app.domain.screening import neutralise

UUID_RE = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
NUMBER_RE = re.compile(r"\b(?:POL|CLM|INV|PAY)-[0-9A-F]{8}\b", re.IGNORECASE)
AMOUNT_RE = re.compile(r"(?:₹|\bRs\.?|\bINR)\s?(\d[\d,]*)")
DATE_RE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
PLAIN_INT_RE = re.compile(r"\d[\d,]*")
MAX_REPLY = 2000
MAX_LIST = 10

KIND_PREFIX = {"POLICY": "POL", "CLAIM": "CLM", "INVOICE": "INV", "PAYOUT": "PAY"}
CANNOT_HELP_TEXT = (
    "I can help with your policies, claims, invoices and payouts, and with questions about your policy wording. "
    "For anything else, please contact support."
)
UNAVAILABLE_TEXT = "I could not reach that information right now. Please try again in a moment."
ESCALATED_TEXT = "I could not find that in your policy documents. Your question has been passed to our team."
REFUSED_TEXT = "I could not ask the documents that question. Please rephrase it as a plain question."


def display_number(prefix: str, entity_id: str) -> str:
    """POL-/CLM-/INV-/PAY- + the first 8 hex of the id, uppercase (CLAUDE.md)."""
    return f"{prefix}-{entity_id.replace('-', '')[:8].upper()}"


def inr(amount: int) -> str:
    """₹ with en-IN grouping, no paise: 500000 -> ₹5,00,000 (the format the UI uses)."""
    digits = str(abs(int(amount)))
    if len(digits) > 3:
        head, tail = digits[:-3], digits[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        digits = ",".join(groups) + "," + tail
    return ("-" if amount < 0 else "") + "₹" + digits


def _day(value: str | None) -> str | None:
    return value[:10] if value else None


# ---- projections (what the model sees) ------------------------------------------------------------------------
def project_policy(p: dict[str, Any]) -> dict[str, Any]:
    return {
        "number": p.get("policy_number") or display_number("POL", p["id"]),
        "product_type": p["product_type"],
        "status": p["status"],
        "coverage_amount_inr": p["coverage_amount_inr"],
        "deductible_inr": p["deductible_inr"],
        "annual_premium_inr": p["annual_premium_inr"],
        "start_date": p.get("start_date"),
        "end_date": p.get("end_date"),
    }


def project_claim(c: dict[str, Any]) -> dict[str, Any]:
    reason = c.get("rejection_reason")
    return {
        "number": c.get("claim_number") or display_number("CLM", c["id"]),
        "policy_number": display_number("POL", c["policy_id"]),
        "status": c["status"],
        "claim_type": c["claim_type"],
        "incident_date": c["incident_date"],
        "claimed_amount_inr": c["claimed_amount_inr"],
        "approved_amount_inr": c.get("approved_amount_inr"),
        "rejection_reason": neutralise(reason) if reason else None,
        "filed_on": _day(c.get("created_at")),
        "status_history": [{"status": h["status"], "date": _day(h["changed_at"])} for h in c.get("status_history", [])],
    }


def project_invoice(i: dict[str, Any]) -> dict[str, Any]:
    return {
        "number": i.get("invoice_number") or display_number("INV", i["id"]),
        "policy_number": display_number("POL", i["policy_id"]),
        "status": i["status"],
        "amount_inr": i["amount_inr"],
        "due_date": i.get("due_date"),
        "paid_on": _day(i.get("paid_at")),
    }


def project_payout(p: dict[str, Any]) -> dict[str, Any]:
    return {
        "number": p.get("payout_number") or display_number("PAY", p["id"]),
        "claim_number": display_number("CLM", p["claim_id"]),
        "status": p["status"],
        "amount_inr": p["amount_inr"],
        "paid_on": _day(p.get("paid_at")),
    }


def refs_of(kind: str, raw: dict[str, Any]) -> dict[str, tuple[str, str]]:
    """number -> (kind, id) for a raw record and the records it points at."""
    out = {display_number(KIND_PREFIX[kind], raw["id"]): (kind, raw["id"])}
    if raw.get("policy_id"):
        out[display_number("POL", raw["policy_id"])] = ("POLICY", raw["policy_id"])
    if raw.get("claim_id"):
        out[display_number("CLM", raw["claim_id"])] = ("CLAIM", raw["claim_id"])
    return out


@dataclass
class ToolResult:
    tool: str
    args: dict[str, Any]
    data: dict[str, Any]  # the projection given to the model, or {"error": "not_found"|"unavailable"|"refused"}
    refs: dict[str, tuple[str, str]] = field(default_factory=dict)
    citations: list[dict[str, Any]] = field(default_factory=list)

    @property
    def error(self) -> str | None:
        return self.data.get("error")

    @property
    def escalated(self) -> bool:
        return self.tool == "ask_policy_documents" and self.data.get("status") == "ESCALATED"


# ---- facts ----------------------------------------------------------------------------------------------------
@dataclass
class Facts:
    numbers: dict[str, tuple[str, str]] = field(default_factory=dict)  # number -> (kind, id)
    amounts: set[int] = field(default_factory=set)
    dates: set[str] = field(default_factory=set)
    any_result: bool = False

    @property
    def ids(self) -> dict[str, str]:
        return {entity_id: number for number, (_, entity_id) in self.numbers.items()}


def _walk(value: Any, key: str, facts: Facts) -> None:
    if isinstance(value, dict):
        for k, v in value.items():
            _walk(v, k, facts)
    elif isinstance(value, list):
        for v in value:
            _walk(v, key, facts)
    elif isinstance(value, bool):
        return
    elif isinstance(value, int) and key.endswith("_inr"):
        facts.amounts.add(value)
    elif isinstance(value, str):
        facts.dates.update(DATE_RE.findall(value))


def collect_facts(results: list[ToolResult]) -> Facts:
    facts = Facts()
    for r in results:
        facts.any_result = True
        facts.numbers.update(r.refs)
        _walk(r.data, "", facts)
        if r.tool == "ask_policy_documents" and isinstance(r.data.get("answer"), str):
            answer = r.data["answer"]
            facts.amounts.update(int(m.replace(",", "")) for m in PLAIN_INT_RE.findall(answer))
            facts.dates.update(DATE_RE.findall(answer))
    return facts


# ---- guard ----------------------------------------------------------------------------------------------------
def guard(reply: str, facts: Facts) -> tuple[str, bool]:
    """04 §10.4. Returns (reply with ids replaced, passed). Steps 2-5 failing -> passed False."""
    ids = facts.ids

    def _swap(m: re.Match[str]) -> str:
        return ids.get(m.group(0).lower(), "")

    text = re.sub(r"[ \t]{2,}", " ", UUID_RE.sub(_swap, reply)).strip()
    if any(n.upper() not in facts.numbers for n in NUMBER_RE.findall(text)):
        return text, False
    for m in AMOUNT_RE.finditer(text):
        try:
            value = int(m.group(1).replace(",", "").strip(","))
        except ValueError:
            return text, False
        if value not in facts.amounts:
            return text, False
    if any(d not in facts.dates for d in DATE_RE.findall(text)):
        return text, False
    if not text or len(text) > MAX_REPLY:
        return text, False
    return text, True


def mentioned_references(reply: str, facts: Facts) -> list[dict[str, str]]:
    """References = records of the tool results the reply names by number, in order of first mention, at most 10."""
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for m in NUMBER_RE.finditer(reply):
        number = m.group(0).upper()
        if number in seen or number not in facts.numbers:
            continue
        seen.add(number)
        kind, entity_id = facts.numbers[number]
        out.append({"kind": kind, "id": entity_id, "number": number})
        if len(out) == MAX_LIST:
            break
    return out


# ---- renderer -------------------------------------------------------------------------------------------------
def _policy_line(p: dict[str, Any]) -> str:
    line = f"{p['number']} — {p['product_type']} — {p['status']} — cover {inr(p['coverage_amount_inr'])}"
    if p.get("end_date"):
        line += f", ends {p['end_date']}"
    return line


def _claim_line(c: dict[str, Any]) -> str:
    line = f"{c['number']} — {c['status']} — {c['claim_type']} — claimed {inr(c['claimed_amount_inr'])}"
    if c.get("approved_amount_inr") is not None:
        line += f", approved {inr(c['approved_amount_inr'])}"
    if c.get("filed_on"):
        line += f", filed {c['filed_on']}"
    if c.get("rejection_reason"):
        line += f". Reason: {c['rejection_reason']}"
    return line


def _invoice_line(i: dict[str, Any]) -> str:
    line = f"{i['number']} — {i['status']} — {inr(i['amount_inr'])}"
    if i["status"] == "OPEN" and i.get("due_date"):
        line += f", due {i['due_date']}"
    if i.get("paid_on"):
        line += f", paid {i['paid_on']}"
    return line


def _payout_line(p: dict[str, Any]) -> str:
    line = f"{p['number']} — {p['status']} — {inr(p['amount_inr'])} for {p['claim_number']}"
    if p.get("paid_on"):
        line += f", paid {p['paid_on']}"
    return line


_LISTS = {
    "list_my_policies": ("policies", "Your policies", "You have no policies yet.", _policy_line),
    "list_my_claims": ("claims", "Your claims", "You have no claims.", _claim_line),
    "list_my_invoices": ("invoices", "Your invoices", "You have no invoices that match.", _invoice_line),
    "list_my_payouts": ("payouts", "Your payouts", "You have no payouts.", _payout_line),
}
_SINGLE = {"get_policy": ("policy", _policy_line), "get_claim": ("claim", _claim_line)}


def _block(r: ToolResult) -> str:
    if r.error == "not_found":
        return f"I could not find {r.args.get('number', 'that record')} among your records."
    if r.error == "refused":
        return REFUSED_TEXT
    if r.error:
        return UNAVAILABLE_TEXT
    if r.tool in _LISTS:
        key, title, empty, line = _LISTS[r.tool]
        items = r.data[key]
        if not items:
            return empty
        shown = items[:MAX_LIST]
        more = f"\n…and {len(items) - len(shown)} more." if len(items) > len(shown) else ""
        return f"{title} ({len(items)}):\n" + "\n".join(f"- {line(i)}" for i in shown) + more
    if r.tool in _SINGLE:
        key, line = _SINGLE[r.tool]
        return line(r.data[key])
    if r.tool == "ask_policy_documents":
        if r.escalated:
            return ESCALATED_TEXT
        sources = "; ".join(f"{s['title']}, {s['section']}" for s in r.data.get("sources", []))
        return r.data.get("answer", "") + (f" (Source: {sources})" if sources else "")
    return UNAVAILABLE_TEXT


def render(results: list[ToolResult]) -> tuple[str, str]:
    """-> (status, text). No result, or only document escalations -> CANNOT_HELP."""
    if not results:
        return "CANNOT_HELP", CANNOT_HELP_TEXT
    text = "\n\n".join(_block(r) for r in results)[:MAX_REPLY]
    status = "CANNOT_HELP" if all(r.escalated for r in results) else "ANSWERED"
    return status, text
