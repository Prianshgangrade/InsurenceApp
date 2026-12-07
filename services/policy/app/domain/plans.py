"""Plan catalog rules (04 section 7): validation helpers and the recommendation function. PURE: no I/O, integers only.

A plan carries an *indicative* premium only (rate in basis points of the coverage); the price a client pays always
comes from a quote (Underwriting, 04 section 1).
"""

from datetime import datetime
from typing import Any

from app.domain.quote_rules import PRODUCT_RULES
from app.domain.serialize import plan_out

MAX_RECOMMENDATIONS = 5
COVERAGE_POINTS = 40  # every candidate fits the desired coverage
BUDGET_WITHIN = 30
BUDGET_NEAR = 12  # over budget by at most 20%
BUDGET_UNSET = 15
PRIORITY_MAX = 20
PRIORITY_UNSET = 10
BENEFITS_MAX = 10
NEAR_BUDGET_PCT = 120  # premium * 100 <= budget * 120


def validate_plan_ranges(product_type: str, min_coverage: int, max_coverage: int) -> list[dict[str, str]]:
    """422 details for the cross-field rules: min < max, both inside the product coverage range (04 section 1.1)."""
    rule = PRODUCT_RULES[product_type]
    out: list[dict[str, str]] = []
    for field, value in (("min_coverage_inr", min_coverage), ("max_coverage_inr", max_coverage)):
        if not rule.coverage_min <= value <= rule.coverage_max:
            out.append({"field": field, "issue": f"must be between {rule.coverage_min} and {rule.coverage_max}"})
    if min_coverage >= max_coverage:
        out.append({"field": "min_coverage_inr", "issue": "must be less than max_coverage_inr"})
    return out


def validate_desired_coverage(product_type: str, desired: int) -> list[dict[str, str]]:
    rule = PRODUCT_RULES[product_type]
    if rule.coverage_min <= desired <= rule.coverage_max:
        return []
    return [{"field": "desired_coverage_inr", "issue": f"must be between {rule.coverage_min} and {rule.coverage_max}"}]


def indicative_premium(desired_coverage: int, rate_bps: int) -> int:
    """desired * rate / 10_000, rounded half up, integers only."""
    return (2 * desired_coverage * rate_bps + 10_000) // 20_000


def _budget(premium: int, budget: int | None) -> tuple[int, bool | None, int | None]:
    """(points, within_budget, budget_over_pct)"""
    if budget is None:
        return BUDGET_UNSET, None, None
    if premium <= budget:
        return BUDGET_WITHIN, True, 0
    over_pct = -(-((premium - budget) * 100) // budget)  # ceil
    return (BUDGET_NEAR if premium * 100 <= budget * NEAR_BUDGET_PCT else 0), False, over_pct


def score_plan(requirements: dict[str, Any], plan: dict[str, Any]) -> dict[str, Any]:
    """Score one eligible plan. `requirements` = {desired_coverage_inr, max_annual_budget_inr|None, priorities[]}."""
    premium = indicative_premium(requirements["desired_coverage_inr"], plan["indicative_rate_bps"])
    budget_points, within, over_pct = _budget(premium, requirements.get("max_annual_budget_inr"))
    priorities: list[str] = list(dict.fromkeys(requirements.get("priorities") or []))
    plan_tags = set(plan["tags"])
    matched = [p for p in priorities if p in plan_tags]
    priority_points = PRIORITY_UNSET if not priorities else PRIORITY_MAX * len(matched) // len(priorities)
    breakdown = {
        "coverage": COVERAGE_POINTS,
        "budget": budget_points,
        "priorities": priority_points,
        "benefits": min(BENEFITS_MAX, len(plan["benefits"])),
    }
    return {
        "plan": plan_out(plan),
        "score": sum(breakdown.values()),
        "indicative_annual_premium_inr": premium,
        "within_budget": within,
        "budget_over_pct": over_pct,
        "matched_tags": matched,
        "score_breakdown": breakdown,
    }


def recommend(requirements: dict[str, Any], plans: list[dict[str, Any]]) -> dict[str, Any]:
    """RecommendationResult of 02 section 2.1. Candidates: ACTIVE plans of the product whose coverage range contains
    the desired coverage. Order: score desc, premium asc, name asc; at most 5."""
    desired = requirements["desired_coverage_inr"]
    candidates = [
        p
        for p in plans
        if p["status"] == "ACTIVE"
        and p["product_type"] == requirements["product_type"]
        and p["min_coverage_inr"] <= desired <= p["max_coverage_inr"]
    ]
    scored = [score_plan(requirements, p) for p in candidates]
    scored.sort(
        key=lambda r: (-r["score"], r["indicative_annual_premium_inr"], r["plan"]["name"].casefold(), r["plan"]["id"])
    )
    top = scored[:MAX_RECOMMENDATIONS]
    return {"recommendations": top, "best_plan_id": top[0]["plan"]["id"] if top else None}


def new_plan_row(plan_id: str, data: dict[str, Any], now: datetime) -> dict[str, Any]:
    return {**data, "id": plan_id, "status": "ACTIVE", "created_at": now, "updated_at": now}
