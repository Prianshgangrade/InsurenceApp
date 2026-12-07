"""UWR-008: tier/decision at 39/40, 59/60, 79/80 (04 §1.3).
UWR-009: premium in whole rupees, half-up rounding, all five 04 §1.5 test vectors (pure and over HTTP)."""

from fractions import Fraction

import pytest

from app.domain.scoring import (
    BASE_RATE_BPS,
    Tier,
    annual_premium,
    assess,
    deductible_factor_bps,
    tier_for,
)
from tests.conftest import INTERNAL, PRODUCT_FACTOR_CODES, VECTORS, quote_input, request_body


# ---- UWR-008 ---------------------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("score", "tier", "decision", "bps"),
    [
        (0, "LOW", "APPROVED", 10_000),
        (39, "LOW", "APPROVED", 10_000),
        (40, "MEDIUM", "APPROVED", 12_500),
        (59, "MEDIUM", "APPROVED", 12_500),
        (60, "HIGH", "APPROVED", 16_000),
        (79, "HIGH", "APPROVED", 16_000),
        (80, "VERY_HIGH", "DECLINED", None),
        (100, "VERY_HIGH", "DECLINED", None),
    ],
)
def test_UWR_008_tier_and_decision_at_boundaries(score, tier, decision, bps):
    assert tier_for(score) == Tier(tier, decision, bps)


def test_UWR_008_every_score_maps_to_exactly_one_tier():
    tiers = [tier_for(s).risk_tier for s in range(101)]
    assert tiers == ["LOW"] * 40 + ["MEDIUM"] * 20 + ["HIGH"] * 20 + ["VERY_HIGH"] * 21


@pytest.mark.parametrize("score", [-1, 101])
def test_UWR_008_out_of_range_score_is_rejected(score):
    with pytest.raises(ValueError):
        tier_for(score)


def test_UWR_008_high_tier_is_approved_with_1_6x_multiplier():
    # AUTO age 20 (15) + prior 3 (18) + vehicle 10 (8) + mileage 25000 (10) + base 20 = 71 -> HIGH
    result = assess(quote_input("AUTO", 20, 3, 1_000_000, 0, {"vehicle_age_years": 10, "annual_mileage": 25_000}))
    assert (result.risk_score, result.risk_tier, result.decision) == (71, "HIGH", "APPROVED")
    assert result.premium is not None and result.premium.tier_multiplier_bps == 16_000
    assert result.premium.annual_premium_inr == 21_120  # 120 bps * 10 lakh * 1.6 * 1.1


def test_UWR_008_score_80_is_declined_and_75_is_approved():
    # HOME: base 20 + age 25 (5) + prior 5 (30) + property 31 (10) + flood (15) = 80 exactly
    result = assess(quote_input("HOME", 25, 5, 2_000_000, 0, {"property_age_years": 31, "flood_zone": True}))
    assert (result.risk_score, result.risk_tier, result.decision, result.premium) == (80, "VERY_HIGH", "DECLINED", None)
    # one point lower (property 11..30 -> 5 points gives 75) stays HIGH and APPROVED
    result = assess(quote_input("HOME", 25, 5, 2_000_000, 0, {"property_age_years": 30, "flood_zone": True}))
    assert (result.risk_score, result.risk_tier, result.decision) == (75, "HIGH", "APPROVED")


# ---- UWR-009 ---------------------------------------------------------------------------------------------------
def test_UWR_009_base_rates():
    assert BASE_RATE_BPS == {"AUTO": 120, "HEALTH": 180, "HOME": 35}


@pytest.mark.parametrize(
    ("deductible", "coverage", "factor"),
    [
        (0, 1_000_000, 11_000),  # ratio 0
        (9_999, 1_000_000, 11_000),  # ratio 99 (floor of 99.99)
        (10_000, 1_000_000, 10_000),  # ratio 100
        (49_999, 1_000_000, 10_000),  # ratio 499
        (50_000, 1_000_000, 9_000),  # ratio 500
        (200_000, 1_000_000, 9_000),  # ratio 2000 (20 % cap)
        (10_009, 1_001_000, 11_000),  # 99.99 -> floor 99, not rounded to 100
        (20_000, 1_001_000, 10_000),  # vector 5: 199.8 -> 199
    ],
)
def test_UWR_009_deductible_factor_uses_floored_ratio_bps(deductible, coverage, factor):
    assert deductible_factor_bps(deductible, coverage) == factor


def _exact(product: str, coverage: int, deductible: int, tier_bps: int) -> Fraction:
    return Fraction(BASE_RATE_BPS[product] * coverage * tier_bps * deductible_factor_bps(deductible, coverage), 10**12)


def test_UWR_009_half_up_rounding_on_exact_half():
    premium = annual_premium("HOME", 1_001_000, 20_000, 10_000)
    assert _exact("HOME", 1_001_000, 20_000, 10_000) == Fraction(7007, 2)  # 3503.5
    assert premium.annual_premium_inr == 3_504


@pytest.mark.parametrize(
    ("product", "coverage", "deductible", "tier_bps"),
    [
        ("HOME", 1_000_003, 0, 12_500),
        ("HOME", 1_234_567, 12_345, 16_000),
        ("HEALTH", 333_333, 0, 12_500),
        ("AUTO", 123_457, 24_691, 10_000),
        ("HOME", 50_000_000, 10_000_000, 16_000),  # largest numerator: exceeds 2^53, must stay exact
        ("HEALTH", 9_999_999, 1_999_999, 16_000),
    ],
)
def test_UWR_009_premium_is_exact_round_half_up_of_the_rational_value(product, coverage, deductible, tier_bps):
    exact = _exact(product, coverage, deductible, tier_bps)
    expected = int(exact) + (1 if exact - int(exact) >= Fraction(1, 2) else 0)

    premium = annual_premium(product, coverage, deductible, tier_bps)

    assert type(premium.annual_premium_inr) is int
    assert premium.annual_premium_inr == expected


@pytest.mark.parametrize(("name", "quote", "score", "tier", "premium"), VECTORS)
def test_UWR_009_reference_vectors_pure(name, quote, score, tier, premium):
    result = assess(quote)

    assert result.risk_score == score, name
    assert result.risk_tier == tier, name
    assert result.decision == ("DECLINED" if premium is None else "APPROVED")
    if premium is None:
        assert result.premium is None
    else:
        assert result.premium is not None and result.premium.annual_premium_inr == premium
    assert sum(f.points for f in result.factors) == score
    assert [f.code for f in result.factors] == [
        "BASE",
        "AGE",
        "PRIOR_CLAIMS",
        *PRODUCT_FACTOR_CODES[quote["product_type"]],
    ]


@pytest.mark.parametrize(("name", "quote", "score", "tier", "premium"), VECTORS)
def test_UWR_009_reference_vectors_over_http(client, name, quote, score, tier, premium):
    response = client.post("/internal/assessments", json=request_body(quote), headers=INTERNAL)

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["risk_score"] == score, name
    assert body["risk_tier"] == tier
    assert body["decision"] == ("DECLINED" if premium is None else "APPROVED")
    assert body["annual_premium_inr"] == premium
    assert premium is None or type(body["annual_premium_inr"]) is int


def test_UWR_009_vector_breakdowns():
    breakdowns = {name: assess(q).premium for name, q, *_ in VECTORS}
    assert {
        k: (v.base_rate_bps, v.tier_multiplier_bps, v.deductible_factor_bps) if v else None
        for k, v in breakdowns.items()
    } == {
        "v1_auto_low": (120, 10_000, 10_000),
        "v2_health_medium": (180, 12_500, 9_000),
        "v3_home_medium": (35, 12_500, 10_000),
        "v4_health_declined": None,
        "v5_home_round_half_up": (35, 10_000, 10_000),
    }
