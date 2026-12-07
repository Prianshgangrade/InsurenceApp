"""Policy lifecycle (pure): 04 §2 state machine, derived EXPIRED, activation dates, cancel rules, coverage decision,
stats aggregation, and construction of the policy row from a quote + invoice.

    -                --POST /policies-->  PENDING_PAYMENT
    PENDING_PAYMENT  --activate------->   ACTIVE        (start = UTC date(paid_at), end = start + 364 days)
    PENDING_PAYMENT  --cancel--------->   CANCELLED     (invoice voided first)
    ACTIVE           --cancel--------->   CANCELLED     (no Billing call)
    ACTIVE           ..end_date < today.. EXPIRED       (derived, never stored)
    CANCELLED is terminal.
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any

from app.domain.timeutil import utc_date
from app.errors import ApiError, validation_error

TERM_DAYS = 364  # end_date = start_date + 364 days -> inclusive 365-day term
POLICY_STATUSES = ("PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED")
PRODUCTS = ("AUTO", "HEALTH", "HOME")


def derived_policy_status(stored_status: str, end_date: date | None, today: date) -> str:
    """02 §2 / 03 §2: stored ACTIVE and end_date < today(UTC) => EXPIRED."""
    if stored_status == "ACTIVE" and end_date is not None and end_date < today:
        return "EXPIRED"
    return stored_status


def term_for(paid_at: datetime) -> tuple[date, date]:
    start = utc_date(paid_at)
    return start, start + timedelta(days=TERM_DAYS)


def build_policy_row(policy_id: str, quote: Mapping[str, Any], invoice_id: str, now: datetime) -> dict[str, Any]:
    return {
        "id": policy_id,
        "quote_id": quote["id"],
        "owner_user_id": quote["owner_user_id"],
        "product_type": quote["product_type"],
        "status": "PENDING_PAYMENT",
        "coverage_amount_inr": quote["coverage_amount_inr"],
        "deductible_inr": quote["deductible_inr"],
        "annual_premium_inr": quote["annual_premium_inr"],
        "risk_score": quote["risk_score"],
        "risk_tier": quote["risk_tier"],
        "invoice_id": invoice_id,
        "start_date": None,
        "end_date": None,
        "cancelled_at": None,
        "cancel_reason": None,
        "created_at": now,
        "updated_at": now,
    }


@dataclass(frozen=True)
class Activation:
    changes: dict[str, Any] | None  # None = idempotent replay: no change, no event


def plan_activation(policy: Mapping[str, Any], invoice_id: str, paid_at: datetime, now: datetime) -> Activation:
    """POST /internal/policies/{id}/activate after the 404. Order per 02 §0: 409 (state) before 422 (business).

    - CANCELLED                         -> 409 INVALID_STATE_TRANSITION
    - invoice_id != policy.invoice_id   -> 422 VALIDATION_ERROR (field invoice_id)
    - stored ACTIVE (incl. derived EXPIRED) with the same invoice -> idempotent 200, no change
    - PENDING_PAYMENT                   -> ACTIVE with the 365-day term
    """
    status = policy["status"]
    if status == "CANCELLED":
        raise ApiError(409, "INVALID_STATE_TRANSITION", "A cancelled policy cannot be activated")
    if invoice_id != policy["invoice_id"]:
        raise validation_error([{"field": "invoice_id", "issue": "does not match the policy's invoice"}])
    if status == "ACTIVE":
        return Activation(changes=None)
    if status != "PENDING_PAYMENT":  # defensive: no other stored status exists (03 §2)
        raise ApiError(409, "INVALID_STATE_TRANSITION", f"A {status} policy cannot be activated")
    start, end = term_for(paid_at)
    return Activation(changes={"status": "ACTIVE", "start_date": start, "end_date": end, "updated_at": now})


@dataclass(frozen=True)
class CancelPlan:
    void_invoice: bool  # PENDING_PAYMENT: Billing voids the invoice first (FAIL: policy not cancelled)
    from_status: str


def plan_cancel(policy: Mapping[str, Any], today: date) -> CancelPlan:
    """Cancel is allowed from PENDING_PAYMENT and (non-expired) ACTIVE only; else 409 INVALID_STATE_TRANSITION."""
    status = derived_policy_status(policy["status"], policy["end_date"], today)
    if status == "PENDING_PAYMENT":
        return CancelPlan(void_invoice=True, from_status=status)
    if status == "ACTIVE":
        return CancelPlan(void_invoice=False, from_status=status)
    raise ApiError(409, "INVALID_STATE_TRANSITION", f"A {status.lower()} policy cannot be cancelled")


def cancel_changes(reason: str | None, now: datetime) -> dict[str, Any]:
    return {"status": "CANCELLED", "cancelled_at": now, "cancel_reason": reason, "updated_at": now}


def coverage_decision(
    stored_status: str, start_date: date | None, end_date: date | None, incident_date: date
) -> tuple[bool, str | None]:
    """04 §2: covered iff stored status is ACTIVE and start <= incident <= end. A policy that has since expired
    (derived) still covers incidents inside its term."""
    if stored_status != "ACTIVE" or start_date is None or end_date is None:
        return False, "POLICY_NOT_ACTIVE"
    if start_date <= incident_date <= end_date:
        return True, None
    return False, "INCIDENT_OUTSIDE_COVERAGE_PERIOD"


@dataclass(frozen=True)
class StatGroup:
    """One GROUP BY row from the repository: stored status, whether it is derived-EXPIRED, product, count, premium."""

    status: str
    expired: bool
    product_type: str
    count: int
    premium_inr: int


def aggregate_stats(groups: Iterable[StatGroup]) -> dict[str, Any]:
    """PolicyStats (02 §2). by_status uses the DERIVED status; active_premium_total_inr sums annual premiums of
    policies whose derived status is ACTIVE."""
    by_status = dict.fromkeys(POLICY_STATUSES, 0)
    by_product = dict.fromkeys(PRODUCTS, 0)
    total = 0
    active_premium = 0
    for g in groups:
        status = "EXPIRED" if g.status == "ACTIVE" and g.expired else g.status
        by_status[status] += g.count
        by_product[g.product_type] += g.count
        total += g.count
        if status == "ACTIVE":
            active_premium += g.premium_inr
    return {
        "total": total,
        "by_status": by_status,
        "by_product": by_product,
        "active_premium_total_inr": active_premium,
    }
