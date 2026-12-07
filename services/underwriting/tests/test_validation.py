"""UWR-003: input validation (04 §1.1) - ranges per product, deductible <= 20% of coverage, exact risk_attributes
keys per product (missing / extra / wrong-product keys -> 422 VALIDATION_ERROR with details). Nothing is stored."""

from typing import Any

import pytest

from app.domain.rules import PRODUCT_RULES, max_deductible_inr, validate_quote_input
from tests.conftest import (
    ALICE_ID,
    AUTO_Q,
    HEALTH_Q,
    HOME_Q,
    INTERNAL,
    VECTORS,
    assert_error,
    request_body,
)

QUOTES = {"AUTO": AUTO_Q, "HEALTH": HEALTH_Q, "HOME": HOME_Q}


def mut(base: dict[str, Any], **over: Any) -> dict[str, Any]:
    return {**base, **over}


def attrs(base: dict[str, Any], **over: Any) -> dict[str, Any]:
    return {**base, "risk_attributes": {**base["risk_attributes"], **over}}


def fields(issues: list[dict[str, str]]) -> set[str]:
    return {i["field"] for i in issues}


# ---- pure rule function -------------------------------------------------------------------------------------
@pytest.mark.parametrize(("name", "quote"), [(v[0], v[1]) for v in VECTORS])
def test_UWR_003_all_reference_vectors_are_valid(name, quote):
    assert validate_quote_input(quote) == [], name


def test_UWR_003_coverage_ranges_match_04_table():
    assert {p: (r.coverage_min_inr, r.coverage_max_inr) for p, r in PRODUCT_RULES.items()} == {
        "AUTO": (100_000, 5_000_000),
        "HEALTH": (300_000, 10_000_000),
        "HOME": (1_000_000, 50_000_000),
    }


@pytest.mark.parametrize("product", ["AUTO", "HEALTH", "HOME"])
def test_UWR_003_coverage_bounds_are_inclusive_per_product(product):
    rule, base = PRODUCT_RULES[product], QUOTES[product]
    for ok in (rule.coverage_min_inr, rule.coverage_max_inr):
        assert validate_quote_input(mut(base, coverage_amount_inr=ok, deductible_inr=0)) == []
    for bad in (rule.coverage_min_inr - 1, rule.coverage_max_inr + 1, 0, -1):
        assert fields(validate_quote_input(mut(base, coverage_amount_inr=bad, deductible_inr=0))) == {
            "coverage_amount_inr"
        }


def test_UWR_003_deductible_cap_is_20_percent_floor_of_coverage():
    assert max_deductible_inr(500_000) == 100_000
    assert max_deductible_inr(1_000_009) == 200_001  # 20_000_180 // 100
    assert validate_quote_input(mut(AUTO_Q, deductible_inr=100_000)) == []
    assert validate_quote_input(mut(AUTO_Q, deductible_inr=0)) == []
    assert fields(validate_quote_input(mut(AUTO_Q, deductible_inr=100_001))) == {"deductible_inr"}
    assert fields(validate_quote_input(mut(AUTO_Q, deductible_inr=-1))) == {"deductible_inr"}
    odd = mut(HOME_Q, coverage_amount_inr=1_000_009)
    assert validate_quote_input(mut(odd, deductible_inr=200_001)) == []
    assert fields(validate_quote_input(mut(odd, deductible_inr=200_002))) == {"deductible_inr"}


@pytest.mark.parametrize(
    ("field", "ok", "bad"),
    [("applicant_age", (18, 99), (17, 100)), ("prior_claims_count", (0, 10), (-1, 11))],
)
def test_UWR_003_common_scalar_bounds(field, ok, bad):
    for value in ok:
        assert validate_quote_input(mut(AUTO_Q, **{field: value})) == []
    for value in bad:
        assert fields(validate_quote_input(mut(AUTO_Q, **{field: value}))) == {field}


@pytest.mark.parametrize(
    ("product", "key", "ok", "bad"),
    [
        ("AUTO", "vehicle_age_years", (0, 30), (-1, 31, 5.0, 5.5, True, "5", None)),
        ("AUTO", "annual_mileage", (0, 100_000), (-1, 100_001, 1000.0, False, "1000", None)),
        ("HEALTH", "bmi", (10.0, 60.0, 10, 60, 22.5), (9.99, 60.01, 9, 61, True, "22.0", None, float("nan"))),
        ("HEALTH", "smoker", (True, False), (1, 0, "true", None)),
        ("HOME", "property_age_years", (0, 200), (-1, 201, 10.0, True, "10", None)),
        ("HOME", "flood_zone", (True, False), (1, 0, "false", None)),
    ],
)
def test_UWR_003_risk_attribute_types_and_ranges(product, key, ok, bad):
    base = QUOTES[product]
    for value in ok:
        assert validate_quote_input(attrs(base, **{key: value})) == [], value
    for value in bad:
        assert fields(validate_quote_input(attrs(base, **{key: value}))) == {f"risk_attributes.{key}"}, value


@pytest.mark.parametrize("product", ["AUTO", "HEALTH", "HOME"])
def test_UWR_003_risk_attributes_need_exactly_the_product_keys(product):
    base = QUOTES[product]
    required = list(PRODUCT_RULES[product].attributes)
    for key in required:  # each missing key is reported by name
        partial = {k: v for k, v in base["risk_attributes"].items() if k != key}
        issues = validate_quote_input(mut(base, risk_attributes=partial))
        assert fields(issues) == {f"risk_attributes.{key}"}
        assert issues[0]["issue"].startswith("required")
    extra = validate_quote_input(attrs(base, color="red"))
    assert fields(extra) == {"risk_attributes.color"}
    assert extra[0]["issue"].startswith("unknown field")
    assert fields(validate_quote_input(mut(base, risk_attributes={}))) == {f"risk_attributes.{k}" for k in required}


@pytest.mark.parametrize(("product", "other"), [("AUTO", "HEALTH"), ("HEALTH", "HOME"), ("HOME", "AUTO")])
def test_UWR_003_wrong_product_attributes_are_rejected(product, other):
    quote = mut(QUOTES[product], risk_attributes=dict(QUOTES[other]["risk_attributes"]))
    issues = fields(validate_quote_input(quote))

    assert issues == {f"risk_attributes.{k}" for k in PRODUCT_RULES[product].attributes} | {
        f"risk_attributes.{k}" for k in PRODUCT_RULES[other].attributes
    }


def test_UWR_003_reports_every_broken_rule_at_once():
    quote = mut(AUTO_Q, applicant_age=17, coverage_amount_inr=99_999, deductible_inr=-5, risk_attributes={"x": 1})
    assert fields(validate_quote_input(quote)) == {
        "applicant_age",
        "coverage_amount_inr",
        "deductible_inr",
        "risk_attributes.vehicle_age_years",
        "risk_attributes.annual_mileage",
        "risk_attributes.x",
    }


def test_UWR_003_unknown_product_and_non_object_attributes():
    assert "product_type" in fields(validate_quote_input(mut(AUTO_Q, product_type="BOAT")))
    assert fields(validate_quote_input(mut(AUTO_Q, risk_attributes=[1, 2]))) == {"risk_attributes"}


# ---- HTTP: 422 VALIDATION_ERROR with details, nothing stored ------------------------------------------------
API_CASES: dict[str, tuple[dict[str, Any], str]] = {
    "age_17": (request_body(applicant_age=17), "applicant_age"),
    "age_100": (request_body(applicant_age=100), "applicant_age"),
    "prior_claims_11": (request_body(prior_claims_count=11), "prior_claims_count"),
    "prior_claims_negative": (request_body(prior_claims_count=-1), "prior_claims_count"),
    "unknown_product": (request_body(product_type="BOAT"), "product_type"),
    "lowercase_product": (request_body(product_type="auto"), "product_type"),
    "coverage_below_min": (request_body(coverage_amount_inr=99_999), "coverage_amount_inr"),
    "coverage_above_max": (request_body(coverage_amount_inr=5_000_001), "coverage_amount_inr"),
    "deductible_over_20pct": (request_body(deductible_inr=100_001), "deductible_inr"),
    "deductible_negative": (request_body(deductible_inr=-1), "deductible_inr"),
    "coverage_float": (request_body(coverage_amount_inr=500_000.5), "coverage_amount_inr"),
    "coverage_whole_float": (request_body(coverage_amount_inr=500_000.0), "coverage_amount_inr"),
    "coverage_string": (request_body(coverage_amount_inr="500000"), "coverage_amount_inr"),
    "age_bool": (request_body(applicant_age=True), "applicant_age"),
    "attrs_extra_key": (
        request_body(risk_attributes={**AUTO_Q["risk_attributes"], "color": "red"}),
        "risk_attributes.color",
    ),
    "attrs_missing_key": (request_body(risk_attributes={"vehicle_age_years": 5}), "risk_attributes.annual_mileage"),
    "attrs_wrong_product": (request_body(risk_attributes={"smoker": False, "bmi": 22.0}), "risk_attributes.smoker"),
    "attrs_vehicle_age_31": (
        request_body(risk_attributes={"vehicle_age_years": 31, "annual_mileage": 1000}),
        "risk_attributes.vehicle_age_years",
    ),
    "attrs_not_object": (request_body(risk_attributes="none"), "risk_attributes"),
    "health_bmi_9_9": (request_body(HEALTH_Q, risk_attributes={"smoker": False, "bmi": 9.9}), "risk_attributes.bmi"),
    "health_smoker_string": (
        request_body(HEALTH_Q, risk_attributes={"smoker": "yes", "bmi": 22.0}),
        "risk_attributes.smoker",
    ),
    "home_coverage_below_min": (request_body(HOME_Q, coverage_amount_inr=999_999), "coverage_amount_inr"),
    "extra_top_level": (request_body(premium_override=1), "premium_override"),
    "requested_by_not_uuid": (request_body(requested_by_user_id="alice"), "requested_by_user_id"),
    "requested_by_uppercase": (request_body(requested_by_user_id=ALICE_ID.upper()), "requested_by_user_id"),
}


@pytest.mark.parametrize("case", list(API_CASES))
def test_UWR_003_invalid_input_is_422_with_details_and_not_stored(client, store, case):
    body, field = API_CASES[case]

    error = assert_error(client.post("/internal/assessments", json=body, headers=INTERNAL), 422, "VALIDATION_ERROR")

    assert error["details"] and all(set(d) == {"field", "issue"} for d in error["details"])
    assert field in {d["field"] for d in error["details"]}, error["details"]
    assert store.keys("uw:*") == []


def test_UWR_003_missing_requested_by_user_id_is_422(client):
    error = assert_error(client.post("/internal/assessments", json=AUTO_Q, headers=INTERNAL), 422, "VALIDATION_ERROR")

    assert {"field": "requested_by_user_id", "issue": "required"} in error["details"]


@pytest.mark.parametrize("body", [[], "x", 1, None])
def test_UWR_003_non_object_body_is_422(client, body):
    assert_error(client.post("/internal/assessments", json=body, headers=INTERNAL), 422, "VALIDATION_ERROR")


def test_UWR_003_boundary_inputs_are_accepted(client):
    edge = request_body(
        HEALTH_Q,
        applicant_age=99,
        prior_claims_count=10,
        coverage_amount_inr=10_000_000,
        deductible_inr=2_000_000,
        risk_attributes={"smoker": False, "bmi": 60},
    )
    assert client.post("/internal/assessments", json=edge, headers=INTERNAL).status_code == 201
