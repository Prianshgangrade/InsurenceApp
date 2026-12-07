"""Deterministic risk scoring, tier/decision and premium (04 §1.2-1.4). Pure functions, integer money only.

Precondition: the input passed `rules.validate_quote_input`. Out-of-domain values raise ValueError (never guess).
"""

from dataclasses import dataclass
from typing import Any

BASE_POINTS = 20
MAX_SCORE = 100
PREMIUM_DENOMINATOR = 10**12  # 10_000 * 10_000 * 10_000: three basis-point scalings
BASE_RATE_BPS = {"AUTO": 120, "HEALTH": 180, "HOME": 35}


@dataclass(frozen=True)
class Factor:
    code: str
    points: int


@dataclass(frozen=True)
class Tier:
    risk_tier: str
    decision: str
    multiplier_bps: int | None  # None iff DECLINED


@dataclass(frozen=True)
class Premium:
    annual_premium_inr: int
    base_rate_bps: int
    tier_multiplier_bps: int
    deductible_factor_bps: int


@dataclass(frozen=True)
class Result:
    risk_score: int
    risk_tier: str
    decision: str
    factors: list[Factor]
    premium: Premium | None  # None iff DECLINED


# ---- common factors (04 §1.2) ---------------------------------------------------------------------------------
def age_points(age: int) -> int:
    if age < 18:
        raise ValueError(f"applicant_age {age} is below 18")
    if age <= 24:
        return 15
    if age <= 34:
        return 5
    if age <= 54:
        return 0
    if age <= 64:
        return 8
    return 15


def prior_claims_points(count: int) -> int:
    if count < 0:
        raise ValueError(f"prior_claims_count {count} is negative")
    return 6 * min(count, 5)


# ---- AUTO ------------------------------------------------------------------------------------------------------
def vehicle_age_points(years: int) -> int:
    if years < 0:
        raise ValueError(f"vehicle_age_years {years} is negative")
    if years <= 2:
        return 0
    if years <= 9:
        return 3
    return 8


def annual_mileage_points(mileage: int) -> int:
    if mileage < 0:
        raise ValueError(f"annual_mileage {mileage} is negative")
    if mileage <= 10_000:
        return 0
    if mileage <= 20_000:
        return 5
    return 10


# ---- HEALTH ----------------------------------------------------------------------------------------------------
def smoker_points(smoker: bool) -> int:
    return 20 if smoker else 0


def bmi_points(bmi: float) -> int:
    if bmi < 18.5:
        return 5
    if bmi < 25:
        return 0
    if bmi < 30:
        return 5
    if bmi < 35:
        return 10
    return 15


# ---- HOME ------------------------------------------------------------------------------------------------------
def property_age_points(years: int) -> int:
    if years < 0:
        raise ValueError(f"property_age_years {years} is negative")
    if years <= 10:
        return 0
    if years <= 30:
        return 5
    return 10


def flood_zone_points(flood_zone: bool) -> int:
    return 15 if flood_zone else 0


# ---- composition -----------------------------------------------------------------------------------------------
def product_factors(product_type: str, attrs: dict[str, Any]) -> list[Factor]:
    if product_type == "AUTO":
        return [
            Factor("VEHICLE_AGE", vehicle_age_points(attrs["vehicle_age_years"])),
            Factor("ANNUAL_MILEAGE", annual_mileage_points(attrs["annual_mileage"])),
        ]
    if product_type == "HEALTH":
        return [Factor("SMOKER", smoker_points(attrs["smoker"])), Factor("BMI", bmi_points(attrs["bmi"]))]
    if product_type == "HOME":
        return [
            Factor("PROPERTY_AGE", property_age_points(attrs["property_age_years"])),
            Factor("FLOOD_ZONE", flood_zone_points(attrs["flood_zone"])),
        ]
    raise ValueError(f"unknown product_type {product_type!r}")


def score_factors(data: dict[str, Any]) -> list[Factor]:
    """All factors in the fixed order of 04 §1.2, 0-point factors included."""
    return [
        Factor("BASE", BASE_POINTS),
        Factor("AGE", age_points(data["applicant_age"])),
        Factor("PRIOR_CLAIMS", prior_claims_points(data["prior_claims_count"])),
        *product_factors(data["product_type"], data["risk_attributes"]),
    ]


def risk_score(factors: list[Factor]) -> int:
    return min(MAX_SCORE, sum(f.points for f in factors))


def tier_for(score: int) -> Tier:
    """04 §1.3."""
    if not 0 <= score <= MAX_SCORE:
        raise ValueError(f"score {score} is outside 0..100")
    if score <= 39:
        return Tier("LOW", "APPROVED", 10_000)
    if score <= 59:
        return Tier("MEDIUM", "APPROVED", 12_500)
    if score <= 79:
        return Tier("HIGH", "APPROVED", 16_000)
    return Tier("VERY_HIGH", "DECLINED", None)


def deductible_factor_bps(deductible_inr: int, coverage_amount_inr: int) -> int:
    ratio_bps = deductible_inr * 10_000 // coverage_amount_inr  # floor
    if ratio_bps < 100:
        return 11_000
    if ratio_bps < 500:
        return 10_000
    return 9_000


def annual_premium(
    product_type: str, coverage_amount_inr: int, deductible_inr: int, tier_multiplier_bps: int
) -> Premium:
    """04 §1.4: integer arithmetic only (Python ints, no float), rounded half up to a whole rupee."""
    base = BASE_RATE_BPS[product_type]
    ded = deductible_factor_bps(deductible_inr, coverage_amount_inr)
    num = base * coverage_amount_inr * tier_multiplier_bps * ded
    amount = (2 * num + PREMIUM_DENOMINATOR) // (2 * PREMIUM_DENOMINATOR)
    return Premium(amount, base, tier_multiplier_bps, ded)


def assess(data: dict[str, Any]) -> Result:
    """Score + tier + decision + premium for one validated QuoteInput. Same input -> same output."""
    factors = score_factors(data)
    score = risk_score(factors)
    tier = tier_for(score)
    premium = None
    if tier.multiplier_bps is not None:
        premium = annual_premium(
            data["product_type"], data["coverage_amount_inr"], data["deductible_inr"], tier.multiplier_bps
        )
    return Result(score, tier.risk_tier, tier.decision, factors, premium)
