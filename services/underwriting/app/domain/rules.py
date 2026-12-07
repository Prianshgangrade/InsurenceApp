"""Input validation rules (04 §1.1), identical to the ones Policy enforces. Pure: input -> list of issues.

The wire schema (app/schemas.py) already guarantees the top-level shape (strict ints, product enum, no unknown
top-level keys). This module adds what depends on the product or on another field: coverage range, deductible cap,
and the exact `risk_attributes` key set with per-key type and range. It also re-checks the scalar ranges so the
function is complete on its own.
"""

from dataclasses import dataclass
from typing import Any

PRODUCTS = ("AUTO", "HEALTH", "HOME")


@dataclass(frozen=True)
class AttributeRule:
    kind: str  # "int" | "number" | "bool"
    minimum: int | float | None = None
    maximum: int | float | None = None


@dataclass(frozen=True)
class ProductRule:
    coverage_min_inr: int
    coverage_max_inr: int
    attributes: dict[str, AttributeRule]


PRODUCT_RULES: dict[str, ProductRule] = {
    "AUTO": ProductRule(
        100_000,
        5_000_000,
        {"vehicle_age_years": AttributeRule("int", 0, 30), "annual_mileage": AttributeRule("int", 0, 100_000)},
    ),
    "HEALTH": ProductRule(
        300_000,
        10_000_000,
        {"smoker": AttributeRule("bool"), "bmi": AttributeRule("number", 10.0, 60.0)},
    ),
    "HOME": ProductRule(
        1_000_000,
        50_000_000,
        {"property_age_years": AttributeRule("int", 0, 200), "flood_zone": AttributeRule("bool")},
    ),
}

APPLICANT_AGE_MIN, APPLICANT_AGE_MAX = 18, 99
PRIOR_CLAIMS_MIN, PRIOR_CLAIMS_MAX = 0, 10
MAX_DEDUCTIBLE_PERCENT = 20


def max_deductible_inr(coverage_amount_inr: int) -> int:
    return coverage_amount_inr * MAX_DEDUCTIBLE_PERCENT // 100


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _check_attribute(rule: AttributeRule, value: Any) -> str | None:
    if rule.kind == "bool":
        return None if isinstance(value, bool) else "must be a boolean"
    if rule.kind == "int" and not _is_int(value):
        return "must be an integer"
    if rule.kind == "number" and not _is_number(value):
        return "must be a number"
    if not (rule.minimum <= value <= rule.maximum):  # type: ignore[operator]  # NaN fails this comparison too
        return f"must be between {rule.minimum} and {rule.maximum}"
    return None


def validate_quote_input(data: dict[str, Any]) -> list[dict[str, str]]:
    """Return `[{field, issue}]` for every rule of 04 §1.1 the input breaks; an empty list means valid."""
    issues: list[dict[str, str]] = []

    def bad(field: str, issue: str) -> None:
        issues.append({"field": field, "issue": issue})

    product = data.get("product_type")
    rule = PRODUCT_RULES.get(product) if isinstance(product, str) else None
    if rule is None:
        bad("product_type", f"must be one of {', '.join(PRODUCTS)}")

    age = data.get("applicant_age")
    if not (_is_int(age) and APPLICANT_AGE_MIN <= age <= APPLICANT_AGE_MAX):
        bad("applicant_age", f"must be an integer between {APPLICANT_AGE_MIN} and {APPLICANT_AGE_MAX}")

    prior = data.get("prior_claims_count")
    if not (_is_int(prior) and PRIOR_CLAIMS_MIN <= prior <= PRIOR_CLAIMS_MAX):
        bad("prior_claims_count", f"must be an integer between {PRIOR_CLAIMS_MIN} and {PRIOR_CLAIMS_MAX}")

    coverage = data.get("coverage_amount_inr")
    coverage_ok = _is_int(coverage) and coverage > 0
    if not coverage_ok:
        bad("coverage_amount_inr", "must be a positive integer (whole rupees)")
    elif rule is not None and not rule.coverage_min_inr <= coverage <= rule.coverage_max_inr:
        bad("coverage_amount_inr", f"must be between {rule.coverage_min_inr} and {rule.coverage_max_inr} for {product}")

    deductible = data.get("deductible_inr")
    if not (_is_int(deductible) and deductible >= 0):
        bad("deductible_inr", "must be a non-negative integer (whole rupees)")
    elif coverage_ok and deductible > max_deductible_inr(coverage):
        bad("deductible_inr", f"must be at most {MAX_DEDUCTIBLE_PERCENT}% of coverage ({max_deductible_inr(coverage)})")

    attrs = data.get("risk_attributes")
    if not isinstance(attrs, dict):
        bad("risk_attributes", "must be an object")
    elif rule is not None:
        for key, attr_rule in rule.attributes.items():
            if key not in attrs:
                bad(f"risk_attributes.{key}", f"required for {product}")
                continue
            problem = _check_attribute(attr_rule, attrs[key])
            if problem:
                bad(f"risk_attributes.{key}", problem)
        for key in attrs:
            if key not in rule.attributes:
                bad(f"risk_attributes.{key}", f"unknown field for {product}")
    return issues
