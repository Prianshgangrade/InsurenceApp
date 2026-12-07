"""Quote rules (pure): QuoteInput validation (04 §1.1), quote construction from an Assessment, derived EXPIRED
status (02 §2) and the purchase checks of POST /policies (02 §2, 04 §2).

Validation is done here on the raw parsed JSON rather than with Pydantic so the exact 04 §1.1 rules (strict ints -
no bools, no floats -, per-product coverage range, deductible <= 20 %, exact risk_attributes key set) live in one
unit-tested function. Policy enforces them BEFORE calling Underwriting (POL-004).
"""

import math
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from app.errors import ApiError

QUOTE_TTL = timedelta(hours=24)
PRODUCTS = ("AUTO", "HEALTH", "HOME")
QUOTE_FIELDS = (
    "product_type",
    "applicant_age",
    "prior_claims_count",
    "coverage_amount_inr",
    "deductible_inr",
    "risk_attributes",
)
QUOTE_STATUSES = ("QUOTED", "DECLINED", "CONVERTED", "EXPIRED")


@dataclass(frozen=True)
class _Int:
    lo: int
    hi: int


@dataclass(frozen=True)
class _Num:
    lo: float
    hi: float


@dataclass(frozen=True)
class _Bool:
    pass


@dataclass(frozen=True)
class ProductRule:
    coverage_min: int
    coverage_max: int
    risk_attributes: dict[str, _Int | _Num | _Bool]


PRODUCT_RULES: dict[str, ProductRule] = {
    "AUTO": ProductRule(100_000, 5_000_000, {"vehicle_age_years": _Int(0, 30), "annual_mileage": _Int(0, 100_000)}),
    "HEALTH": ProductRule(300_000, 10_000_000, {"smoker": _Bool(), "bmi": _Num(10.0, 60.0)}),
    "HOME": ProductRule(1_000_000, 50_000_000, {"property_age_years": _Int(0, 200), "flood_zone": _Bool()}),
}


def is_int(value: Any) -> bool:
    return type(value) is int  # bool is a subclass of int; JSON floats (even 5.0) are not ints


def is_number(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def _check(spec: _Int | _Num | _Bool, value: Any) -> str | None:
    if isinstance(spec, _Bool):
        return None if type(value) is bool else "must be a boolean"
    if isinstance(spec, _Int):
        if not is_int(value):
            return "must be an integer"
        return None if spec.lo <= value <= spec.hi else f"must be between {spec.lo} and {spec.hi}"
    if not is_number(value):
        return "must be a number"
    return None if spec.lo <= value <= spec.hi else f"must be between {spec.lo} and {spec.hi}"


def validate_quote_input(data: Any) -> list[dict[str, str]]:
    """All 04 §1.1 violations as [{field, issue}] (empty list = valid). Unknown fields are violations (02 §0)."""
    if not isinstance(data, Mapping):
        return [{"field": "body", "issue": "must be a JSON object"}]
    issues: list[dict[str, str]] = []

    def bad(field: str, issue: str) -> None:
        issues.append({"field": field, "issue": issue})

    for key in data:
        if key not in QUOTE_FIELDS:
            bad(str(key), "unknown field")
    for key in QUOTE_FIELDS:
        if key not in data:
            bad(key, "required")

    product = data.get("product_type")
    if "product_type" in data and product not in PRODUCTS:
        bad("product_type", "must be one of AUTO, HEALTH, HOME")
    if "applicant_age" in data and (problem := _check(_Int(18, 99), data["applicant_age"])):
        bad("applicant_age", problem)
    if "prior_claims_count" in data and (problem := _check(_Int(0, 10), data["prior_claims_count"])):
        bad("prior_claims_count", problem)

    rule = PRODUCT_RULES.get(product) if isinstance(product, str) else None
    coverage = data.get("coverage_amount_inr")
    coverage_ok = False
    if "coverage_amount_inr" in data:
        if not is_int(coverage):
            bad("coverage_amount_inr", "must be an integer number of rupees")
        elif rule is None:
            coverage_ok = coverage > 0
            if not coverage_ok:
                bad("coverage_amount_inr", "must be positive")
        elif not rule.coverage_min <= coverage <= rule.coverage_max:
            bad("coverage_amount_inr", f"must be between {rule.coverage_min} and {rule.coverage_max} for {product}")
        else:
            coverage_ok = True

    if "deductible_inr" in data:
        deductible = data["deductible_inr"]
        if not is_int(deductible):
            bad("deductible_inr", "must be an integer number of rupees")
        elif deductible < 0:
            bad("deductible_inr", "must be >= 0")
        elif coverage_ok and deductible > coverage * 20 // 100:
            bad("deductible_inr", "must be at most 20% of coverage_amount_inr")

    if "risk_attributes" in data:
        attrs = data["risk_attributes"]
        if not isinstance(attrs, Mapping):
            bad("risk_attributes", "must be an object")
        elif rule is not None:
            for key in attrs:
                if key not in rule.risk_attributes:
                    bad(f"risk_attributes.{key}", f"unknown field for {product}")
            for key, spec in rule.risk_attributes.items():
                if key not in attrs:
                    bad(f"risk_attributes.{key}", "required")
                elif problem := _check(spec, attrs[key]):
                    bad(f"risk_attributes.{key}", problem)
    return issues


def derived_quote_status(stored_status: str, expires_at: datetime, now: datetime) -> str:
    """02 §2: EXPIRED is derived - stored QUOTED and now >= expires_at. Never stored."""
    return "EXPIRED" if stored_status == "QUOTED" and now >= expires_at else stored_status


def build_quote_row(
    quote_id: str, owner_user_id: str, quote_input: Mapping[str, Any], assessment: Mapping[str, Any], now: datetime
) -> dict[str, Any]:
    """Persisted quote (03 §2) from validated input + the Underwriting Assessment (02 §3). Policy never computes
    scores or premiums itself (02 §3)."""
    declined = assessment["decision"] == "DECLINED"
    return {
        "id": quote_id,
        "owner_user_id": owner_user_id,
        "status": "DECLINED" if declined else "QUOTED",
        "product_type": quote_input["product_type"],
        "applicant_age": quote_input["applicant_age"],
        "prior_claims_count": quote_input["prior_claims_count"],
        "coverage_amount_inr": quote_input["coverage_amount_inr"],
        "deductible_inr": quote_input["deductible_inr"],
        "risk_attributes": dict(quote_input["risk_attributes"]),
        "assessment_id": assessment["id"],
        "risk_score": assessment["risk_score"],
        "risk_tier": assessment["risk_tier"],
        "decision": assessment["decision"],
        "annual_premium_inr": None if declined else assessment["annual_premium_inr"],
        "expires_at": now + QUOTE_TTL,
        "created_at": now,
    }


def check_purchasable(quote: Mapping[str, Any], now: datetime) -> None:
    """POST /policies checks after the 404 (missing / not own), in 02 §0 order: 409 state before 422 business."""
    if quote["status"] == "CONVERTED":
        raise ApiError(409, "QUOTE_ALREADY_USED", "This quote has already been used to buy a policy")
    status = derived_quote_status(quote["status"], quote["expires_at"], now)
    if status == "EXPIRED":
        raise ApiError(422, "QUOTE_EXPIRED", "This quote has expired; request a new quote")
    if status == "DECLINED" or quote["decision"] == "DECLINED" or quote["annual_premium_inr"] is None:
        raise ApiError(422, "QUOTE_DECLINED", "A declined quote cannot be converted to a policy")
