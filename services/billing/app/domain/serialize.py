"""Repository rows -> wire dicts (02 §5). Display numbers are computed here and never stored (CLAUDE.md);
`currency` is the constant "INR" (never stored); storage-only fields (method_type, token_last4) never leak."""

from datetime import date
from typing import Any

from app.domain.timeutil import to_iso


def display_number(prefix: str, entity_id: str) -> str:
    """`INV-`/`PAY-` + first 8 hex of the id, uppercase."""
    return f"{prefix}-{entity_id[:8].upper()}"


def _iso_or_none(value: Any) -> str | None:
    return to_iso(value) if value is not None else None


def _date(value: date | str) -> str:
    return value if isinstance(value, str) else value.isoformat()


def invoice_out(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "invoice_number": display_number("INV", row["id"]),
        "policy_id": row["policy_id"],
        "owner_user_id": row["owner_user_id"],
        "amount_inr": row["amount_inr"],
        "currency": "INR",
        "status": row["status"],
        "due_date": _date(row["due_date"]),
        "paid_at": _iso_or_none(row["paid_at"]),
        "policy_synced": row["policy_synced"],
        "created_at": to_iso(row["created_at"]),
    }


def payment_out(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "invoice_id": row["invoice_id"],
        "amount_inr": row["amount_inr"],
        "status": row["status"],
        "failure_code": row["failure_code"],
        "created_at": to_iso(row["created_at"]),
    }


def payout_out(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "payout_number": display_number("PAY", row["id"]),
        "claim_id": row["claim_id"],
        "policy_id": row["policy_id"],
        "owner_user_id": row["owner_user_id"],
        "amount_inr": row["amount_inr"],
        "currency": "INR",
        "status": row["status"],
        "paid_at": _iso_or_none(row["paid_at"]),
        "claim_synced": row["claim_synced"],
        "created_at": to_iso(row["created_at"]),
    }


def ledger_out(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "seq": row["seq"],
        "txn_id": row["txn_id"],
        "account": row["account"],
        "direction": row["direction"],
        "amount_inr": row["amount_inr"],
        "ref_type": row["ref_type"],
        "ref_id": row["ref_id"],
        "created_at": to_iso(row["created_at"]),
    }


def page_out(items: list[dict[str, Any]], page: int, page_size: int, total: int) -> dict[str, Any]:
    return {"items": items, "page": page, "page_size": page_size, "total": total}
