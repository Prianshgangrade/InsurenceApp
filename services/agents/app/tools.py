"""The self-service agent's tools (04 §10.3): reads on behalf of the caller (calls O, P), projected for the model.

Every tool returns a ToolResult and never raises: a record that is not among the caller's own -> `not_found`; a peer
that fails -> `unavailable`; Rag refusing a question (its own screen, 422) -> `refused`.
"""

from collections.abc import Callable
from typing import Any

from app.clients.peers import OnBehalfOf, PeerError, Peers
from app.domain.facts import (
    ToolResult,
    display_number,
    project_claim,
    project_invoice,
    project_payout,
    project_policy,
    refs_of,
)

LIST_SIZE = 50
STATUSES = {
    "list_my_policies": ["PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED"],
    "list_my_claims": ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "PAID"],
    "list_my_invoices": ["OPEN", "PAID", "VOID"],
    "list_my_payouts": ["PENDING", "PAID"],
}


def _status_param(name: str) -> dict[str, Any]:
    return {"type": "string", "enum": STATUSES[name], "description": "Only records with this status (optional)."}


def _fn(name: str, description: str, properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": False,
            },
        },
    }


_NUMBER = {"type": "string", "description": "The display number, e.g. CLM-1A2B3C4D."}
TOOL_SCHEMAS: list[dict[str, Any]] = [
    _fn("list_my_policies", "The caller's insurance policies, newest first.",
        {"status": _status_param("list_my_policies")}, []),
    _fn("get_policy", "One of the caller's policies by its POL- number.", {"number": _NUMBER}, ["number"]),
    _fn("list_my_claims", "The caller's claims with status history, newest first.",
        {"status": _status_param("list_my_claims")}, []),
    _fn("get_claim", "One of the caller's claims by its CLM- number.", {"number": _NUMBER}, ["number"]),
    _fn("list_my_invoices", "The caller's premium invoices, newest first.",
        {"status": _status_param("list_my_invoices")}, []),
    _fn("list_my_payouts", "The caller's claim payouts, newest first.", {"status": _status_param("list_my_payouts")},
        []),
    _fn("ask_policy_documents", "Ask the policy documents (wording, cover, exclusions, how claims work).",
        {"question": {"type": "string", "minLength": 3, "maxLength": 500}}, ["question"]),
]  # fmt: skip
TOOL_NAMES = {t["function"]["name"] for t in TOOL_SCHEMAS}


class Toolbox:
    """Runs tools for one caller. `who` carries the caller's identity exactly as the gateway sent it."""

    def __init__(self, peers: Peers, who: OnBehalfOf):
        self._peers = peers
        self._who = who

    def run(self, name: str, args: dict[str, Any]) -> ToolResult:
        handler: Callable[[dict[str, Any]], ToolResult] | None = getattr(self, f"_t_{name}", None)
        if name not in TOOL_NAMES or handler is None or not isinstance(args, dict):
            return ToolResult(name if isinstance(name, str) else "?", {}, {"error": "unavailable"})
        try:
            return handler(args)
        except PeerError as exc:
            if name == "ask_policy_documents" and exc.status == 422:
                return ToolResult(name, args, {"error": "refused"})
            return ToolResult(name, args, {"error": "unavailable"})
        except (KeyError, TypeError, ValueError):  # an unexpected peer shape is a contract bug: never trust it
            return ToolResult(name, args, {"error": "unavailable"})

    # ---- helpers -------------------------------------------------------------------------------------------------
    def _list(self, peer: str, path: str, args: dict[str, Any], tool: str, size: int = LIST_SIZE) -> list[dict]:
        params: dict[str, Any] = {"page_size": size}
        status = args.get("status")
        if status in STATUSES[tool]:
            params["status"] = status
        return list(self._peers.obo_get(self._who, peer, path, params)["items"])

    @staticmethod
    def _number(args: dict[str, Any]) -> str:
        return str(args.get("number", "")).strip().upper()

    def _listing(self, tool: str, key: str, kind: str, rows: list[dict], project: Callable, args: dict) -> ToolResult:
        refs: dict[str, tuple[str, str]] = {}
        for row in rows:
            refs.update(refs_of(kind, row))
        return ToolResult(tool, args, {key: [project(r) for r in rows]}, refs)

    # ---- tools ---------------------------------------------------------------------------------------------------
    def _t_list_my_policies(self, args: dict[str, Any]) -> ToolResult:
        rows = self._list("policy", "/policies", args, "list_my_policies")
        return self._listing("list_my_policies", "policies", "POLICY", rows, project_policy, args)

    def _t_list_my_claims(self, args: dict[str, Any]) -> ToolResult:
        rows = self._list("claims", "/claims", args, "list_my_claims")
        return self._listing("list_my_claims", "claims", "CLAIM", rows, project_claim, args)

    def _t_list_my_invoices(self, args: dict[str, Any]) -> ToolResult:
        rows = self._list("billing", "/billing/invoices", args, "list_my_invoices")
        number = self._number(args) if args.get("number") else None
        if number:
            rows = [r for r in rows if display_number("INV", r["id"]) == number]
            if not rows:
                return ToolResult("list_my_invoices", args, {"error": "not_found"})
        return self._listing("list_my_invoices", "invoices", "INVOICE", rows, project_invoice, args)

    def _t_list_my_payouts(self, args: dict[str, Any]) -> ToolResult:
        rows = self._list("billing", "/billing/payouts", args, "list_my_payouts")
        number = self._number(args) if args.get("number") else None
        if number:
            rows = [r for r in rows if display_number("PAY", r["id"]) == number]
            if not rows:
                return ToolResult("list_my_payouts", args, {"error": "not_found"})
        return self._listing("list_my_payouts", "payouts", "PAYOUT", rows, project_payout, args)

    def _get(self, tool: str, kind: str, prefix: str, peer: str, path: str, key: str, project: Callable, args: dict):
        number = self._number(args)
        entity_id = args.get("id")  # the update loop already knows the id (04 §10.5)
        if not entity_id:
            rows = self._peers.obo_get(self._who, peer, path, {"page_size": 100})["items"]
            entity_id = next((r["id"] for r in rows if display_number(prefix, r["id"]) == number), None)
        if not entity_id:
            return ToolResult(tool, args, {"error": "not_found"})
        try:
            row = self._peers.obo_get(self._who, peer, f"{path}/{entity_id}")
        except PeerError as exc:
            if exc.status == 404:
                return ToolResult(tool, args, {"error": "not_found"})
            raise
        return ToolResult(tool, args, {key: project(row)}, refs_of(kind, row))

    def _t_get_policy(self, args: dict[str, Any]) -> ToolResult:
        return self._get("get_policy", "POLICY", "POL", "policy", "/policies", "policy", project_policy, args)

    def _t_get_claim(self, args: dict[str, Any]) -> ToolResult:
        return self._get("get_claim", "CLAIM", "CLM", "claims", "/claims", "claim", project_claim, args)

    def _t_ask_policy_documents(self, args: dict[str, Any]) -> ToolResult:
        question = str(args.get("question", "")).strip()[:500]
        if len(question) < 3:
            return ToolResult("ask_policy_documents", args, {"error": "refused"})
        answer = self._peers.obo_rag_query(self._who, question)
        citations = list(answer.get("citations") or [])
        data = {
            "status": answer["status"],
            "answer": answer.get("answer"),
            "sources": [{"title": c["title"], "section": c["section"]} for c in citations],
        }
        return ToolResult("ask_policy_documents", {"question": question}, data, {}, citations)
