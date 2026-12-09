"""The admin copilot's decision (04 §10.11). Pure: APPROVE, LEAVE (with reasons) or WAIT for one SUBMITTED claim."""

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from app.domain.facts import inr

LIMITS_INR = {"AUTO": 5_000, "HEALTH": 25_000, "HOME": 50_000}  # 04 §3.4, §10.11 (Claims checks them again)
ASSESSMENT_GRACE = timedelta(hours=24)


@dataclass
class Decision:
    action: str  # "APPROVE" | "LEAVE" | "WAIT"
    approved_amount_inr: int | None = None
    reasons: list[str] = field(default_factory=list)


def max_payable(claim: dict[str, Any]) -> int:
    snap = claim["policy_snapshot"]
    return max(0, min(claim["claimed_amount_inr"], snap["coverage_amount_inr"]) - snap["deductible_inr"])


def copilot_decision(
    claim: dict[str, Any], assessment: dict[str, Any] | None, report: dict[str, Any] | None,
    standing: str | None, now: datetime, limits: dict[str, int] = LIMITS_INR,
) -> Decision:  # fmt: skip
    product = claim["policy_snapshot"]["product_type"]
    immediate = []
    if claim["claimed_amount_inr"] > limits[product]:
        immediate.append("OVER_LIMIT")
    payable = max_payable(claim)
    if payable < 1:
        immediate.append("NOTHING_PAYABLE")
    if immediate:
        return Decision("LEAVE", None, immediate)

    reasons: list[str] = []
    if assessment is None:
        filed = datetime.fromisoformat(claim["created_at"].replace("Z", "+00:00"))
        if now - filed < ASSESSMENT_GRACE:
            return Decision("WAIT")
        reasons.append("NO_ASSESSMENT")
    elif assessment.get("state") == "RUNNING":
        return Decision("WAIT")
    elif assessment.get("state") == "FAILED":
        reasons.append("ASSESSMENT_FAILED")
    else:
        if assessment.get("verdict") != "ELIGIBLE":
            reasons.append("NOT_ELIGIBLE")
        if assessment.get("warnings"):
            reasons.append("ASSESSMENT_WARNINGS")
    if report is None:
        return Decision("WAIT")
    if report["level"] != "LOW":
        reasons.append("FRAUD_RISK")
    if standing is None:
        return Decision("WAIT")  # fail-closed: never approve for an unknown standing
    if standing == "BANNED":
        reasons.append("USER_BANNED")
    if reasons:
        return Decision("LEAVE", None, reasons)
    return Decision("APPROVE", payable, [])


def approval_note(product: str, claimed: int, limit: int) -> str:
    return (
        f"Approved automatically by the admin copilot: {product} claim of {inr(claimed)} is within the {inr(limit)} "
        "limit, the assessment is ELIGIBLE with no warnings and the fraud check is LOW."
    )
