"""UWR-004..007: pure factor functions (04 §1.2), every band boundary.

UWR-004 BASE + AGE + PRIOR_CLAIMS + clamp to 100 · UWR-005 AUTO · UWR-006 HEALTH · UWR-007 HOME
"""

import pytest

from app.domain.scoring import (
    BASE_POINTS,
    Factor,
    age_points,
    annual_mileage_points,
    bmi_points,
    flood_zone_points,
    prior_claims_points,
    property_age_points,
    risk_score,
    score_factors,
    smoker_points,
    vehicle_age_points,
)
from tests.conftest import quote_input


# ---- UWR-004: common factors ---------------------------------------------------------------------------------
def test_UWR_004_base_is_20():
    assert BASE_POINTS == 20
    factors = score_factors(quote_input("AUTO", 40, 0, 500_000, 0, {"vehicle_age_years": 0, "annual_mileage": 0}))
    assert factors[0] == Factor("BASE", 20)


@pytest.mark.parametrize(
    ("age", "points"),
    [
        (18, 15), (24, 15),  # 18-24
        (25, 5), (34, 5),  # 25-34
        (35, 0), (54, 0),  # 35-54
        (55, 8), (64, 8),  # 55-64
        (65, 15), (99, 15),  # 65+
    ],
)  # fmt: skip
def test_UWR_004_age_bands_at_every_boundary(age, points):
    assert age_points(age) == points


def test_UWR_004_age_is_total_over_the_valid_domain():
    expected = {a: 15 if a <= 24 else 5 if a <= 34 else 0 if a <= 54 else 8 if a <= 64 else 15 for a in range(18, 100)}
    assert {a: age_points(a) for a in range(18, 100)} == expected


def test_UWR_004_age_below_18_is_a_precondition_violation():
    with pytest.raises(ValueError):
        age_points(17)


@pytest.mark.parametrize(("count", "points"), [(0, 0), (1, 6), (2, 12), (3, 18), (4, 24), (5, 30), (6, 30), (10, 30)])
def test_UWR_004_prior_claims_is_6_per_claim_capped_at_5(count, points):
    assert prior_claims_points(count) == points


def test_UWR_004_prior_claims_negative_is_a_precondition_violation():
    with pytest.raises(ValueError):
        prior_claims_points(-1)


def test_UWR_004_score_is_the_sum_clamped_to_100():
    assert risk_score([Factor("BASE", 20), Factor("AGE", 5)]) == 25
    assert risk_score([Factor("A", 60), Factor("B", 40)]) == 100
    assert risk_score([Factor("A", 70), Factor("B", 50)]) == 100  # clamp
    assert risk_score([]) == 0


def test_UWR_004_common_factors_come_first_in_fixed_order():
    factors = score_factors(quote_input("HOME", 60, 7, 2_000_000, 0, {"property_age_years": 0, "flood_zone": False}))
    assert factors[:3] == [Factor("BASE", 20), Factor("AGE", 8), Factor("PRIOR_CLAIMS", 30)]


# ---- UWR-005: AUTO -------------------------------------------------------------------------------------------
@pytest.mark.parametrize(("years", "points"), [(0, 0), (2, 0), (3, 3), (9, 3), (10, 8), (30, 8)])
def test_UWR_005_vehicle_age_bands(years, points):
    assert vehicle_age_points(years) == points


@pytest.mark.parametrize(
    ("mileage", "points"), [(0, 0), (10_000, 0), (10_001, 5), (20_000, 5), (20_001, 10), (100_000, 10)]
)
def test_UWR_005_annual_mileage_bands(mileage, points):
    assert annual_mileage_points(mileage) == points


def test_UWR_005_auto_factor_order_includes_zero_point_factors():
    factors = score_factors(quote_input("AUTO", 40, 0, 500_000, 0, {"vehicle_age_years": 1, "annual_mileage": 500}))
    assert [(f.code, f.points) for f in factors] == [
        ("BASE", 20),
        ("AGE", 0),
        ("PRIOR_CLAIMS", 0),
        ("VEHICLE_AGE", 0),
        ("ANNUAL_MILEAGE", 0),
    ]


def test_UWR_005_auto_negative_inputs_are_precondition_violations():
    with pytest.raises(ValueError):
        vehicle_age_points(-1)
    with pytest.raises(ValueError):
        annual_mileage_points(-1)


# ---- UWR-006: HEALTH -----------------------------------------------------------------------------------------
def test_UWR_006_smoker_adds_20():
    assert smoker_points(True) == 20
    assert smoker_points(False) == 0


@pytest.mark.parametrize(
    ("bmi", "points"),
    [
        (10.0, 5), (18.49, 5),  # < 18.5
        (18.5, 0), (24.99, 0),  # 18.5 <= x < 25
        (25, 0 + 5), (25.0, 5), (29.99, 5),  # 25 <= x < 30
        (30.0, 10), (34.99, 10),  # 30 <= x < 35
        (35.0, 15), (60.0, 15),  # >= 35
    ],
)  # fmt: skip
def test_UWR_006_bmi_bands_at_boundaries_18_5_25_30_35(bmi, points):
    assert bmi_points(bmi) == points


def test_UWR_006_health_factor_order_includes_zero_point_factors():
    factors = score_factors(quote_input("HEALTH", 40, 0, 500_000, 0, {"smoker": False, "bmi": 22.0}))
    assert [(f.code, f.points) for f in factors] == [
        ("BASE", 20),
        ("AGE", 0),
        ("PRIOR_CLAIMS", 0),
        ("SMOKER", 0),
        ("BMI", 0),
    ]


# ---- UWR-007: HOME -------------------------------------------------------------------------------------------
@pytest.mark.parametrize(("years", "points"), [(0, 0), (10, 0), (11, 5), (30, 5), (31, 10), (200, 10)])
def test_UWR_007_property_age_bands(years, points):
    assert property_age_points(years) == points


def test_UWR_007_flood_zone_adds_15():
    assert flood_zone_points(True) == 15
    assert flood_zone_points(False) == 0


def test_UWR_007_home_factor_order_includes_zero_point_factors():
    factors = score_factors(quote_input("HOME", 40, 0, 2_000_000, 0, {"property_age_years": 11, "flood_zone": False}))
    assert [(f.code, f.points) for f in factors] == [
        ("BASE", 20),
        ("AGE", 0),
        ("PRIOR_CLAIMS", 0),
        ("PROPERTY_AGE", 5),
        ("FLOOD_ZONE", 0),
    ]


def test_UWR_007_home_negative_property_age_is_a_precondition_violation():
    with pytest.raises(ValueError):
        property_age_points(-1)


def test_UWR_007_unknown_product_is_rejected_by_the_pure_scorer():
    with pytest.raises(ValueError):
        score_factors(quote_input("BOAT", 40, 0, 1, 0, {}))
