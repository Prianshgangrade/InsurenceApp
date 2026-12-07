"""Repository rows -> wire dicts (02 §2). Derived statuses and display numbers are computed here, never stored:
`policy_number` = "POL-" + first 8 hex of the id, uppercased (CLAUDE.md). Currency is the constant "INR"."""

from datetime import date, datetime
from typing import Any

from app.domain.policy_rules import coverage_decision, derived_policy_status
from app.domain.quote_rules import derived_quote_status
from app.domain.timeutil import to_iso

CURRENCY = "INR"


def display_number(prefix: str, entity_id: str) -> str:
    return f"{prefix}-{entity_id.replace('-', '')[:8].upper()}"


def _iso_or_none(value: datetime | None) -> str | None:
    return to_iso(value) if value is not None else None


def _date_or_none(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def quote_out(row: dict[str, Any], now: datetime) -> dict[str, Any]:
    return {
        "id": row["id"],
        "owner_user_id": row["owner_user_id"],
        "status": derived_quote_status(row["status"], row["expires_at"], now),
        "product_type": row["product_type"],
        "applicant_age": row["applicant_age"],
        "prior_claims_count": row["prior_claims_count"],
        "coverage_amount_inr": row["coverage_amount_inr"],
        "deductible_inr": row["deductible_inr"],
        "risk_attributes": row["risk_attributes"],
        "assessment_id": row["assessment_id"],
        "risk_score": row["risk_score"],
        "risk_tier": row["risk_tier"],
        "decision": row["decision"],
        "annual_premium_inr": row["annual_premium_inr"],
        "currency": CURRENCY,
        "expires_at": to_iso(row["expires_at"]),
        "created_at": to_iso(row["created_at"]),
    }


def policy_out(row: dict[str, Any], today: date) -> dict[str, Any]:
    return {
        "id": row["id"],
        "policy_number": display_number("POL", row["id"]),
        "owner_user_id": row["owner_user_id"],
        "quote_id": row["quote_id"],
        "product_type": row["product_type"],
        "status": derived_policy_status(row["status"], row["end_date"], today),
        "coverage_amount_inr": row["coverage_amount_inr"],
        "deductible_inr": row["deductible_inr"],
        "annual_premium_inr": row["annual_premium_inr"],
        "currency": CURRENCY,
        "risk_score": row["risk_score"],
        "risk_tier": row["risk_tier"],
        "start_date": _date_or_none(row["start_date"]),
        "end_date": _date_or_none(row["end_date"]),
        "invoice_id": row["invoice_id"],
        "cancelled_at": _iso_or_none(row["cancelled_at"]),
        "cancel_reason": row["cancel_reason"],
        "created_at": to_iso(row["created_at"]),
        "updated_at": to_iso(row["updated_at"]),
    }


def coverage_out(row: dict[str, Any], incident_date: date, today: date) -> dict[str, Any]:
    covered, reason = coverage_decision(row["status"], row["start_date"], row["end_date"], incident_date)
    return {
        "policy_id": row["id"],
        "owner_user_id": row["owner_user_id"],
        "product_type": row["product_type"],
        "status": derived_policy_status(row["status"], row["end_date"], today),
        "covered": covered,
        "reason": reason,
        "coverage_amount_inr": row["coverage_amount_inr"],
        "deductible_inr": row["deductible_inr"],
        "start_date": _date_or_none(row["start_date"]),
        "end_date": _date_or_none(row["end_date"]),
    }


def page_out(items: list[dict[str, Any]], page: int, page_size: int, total: int) -> dict[str, Any]:
    return {"items": items, "page": page, "page_size": page_size, "total": total}


def plan_out(row: dict[str, Any]) -> dict[str, Any]:
    """02 section 2.1 Plan."""
    return {
        "id": row["id"],
        "product_type": row["product_type"],
        "name": row["name"],
        "tagline": row["tagline"],
        "description": row["description"],
        "min_coverage_inr": row["min_coverage_inr"],
        "max_coverage_inr": row["max_coverage_inr"],
        "indicative_rate_bps": row["indicative_rate_bps"],
        "benefits": list(row["benefits"]),
        "exclusions": list(row["exclusions"]),
        "tags": list(row["tags"]),
        "status": row["status"],
        "created_at": to_iso(row["created_at"]),
        "updated_at": to_iso(row["updated_at"]),
    }
