"""Builds the wire/storage `Assessment` document (02 §3) from a validated request, and the list filter.

Pure: the id and the time are inputs.
"""

from datetime import datetime
from typing import Any

from app.domain.scoring import assess
from app.domain.timeutil import to_iso

QUOTE_INPUT_KEYS = (
    "product_type",
    "applicant_age",
    "prior_claims_count",
    "coverage_amount_inr",
    "deductible_inr",
    "risk_attributes",
)


def build_assessment(request: dict[str, Any], *, assessment_id: str, now: datetime) -> dict[str, Any]:
    quote_input = {k: request[k] for k in QUOTE_INPUT_KEYS}  # echo of QuoteInput (no requested_by_user_id)
    result = assess(quote_input)
    premium = result.premium
    breakdown = None
    if premium is not None:
        breakdown = {
            "base_rate_bps": premium.base_rate_bps,
            "tier_multiplier_bps": premium.tier_multiplier_bps,
            "deductible_factor_bps": premium.deductible_factor_bps,
        }
    return {
        "id": assessment_id,
        "requested_by_user_id": request["requested_by_user_id"],
        "input": quote_input,
        "risk_score": result.risk_score,
        "risk_tier": result.risk_tier,
        "decision": result.decision,
        "factors": [{"code": f.code, "points": f.points} for f in result.factors],
        "annual_premium_inr": premium.annual_premium_inr if premium is not None else None,
        "premium_breakdown": breakdown,
        "created_at": to_iso(now),
    }


def matches(doc: dict[str, Any], *, decision: str | None, risk_tier: str | None, product_type: str | None) -> bool:
    """In-memory list filter (03 §3: the list endpoint filters after loading from the ZSET)."""
    return (
        (decision is None or doc["decision"] == decision)
        and (risk_tier is None or doc["risk_tier"] == risk_tier)
        and (product_type is None or doc["input"]["product_type"] == product_type)
    )
