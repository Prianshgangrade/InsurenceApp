"""AGT-014: the claim helper's pure rules (04 §10.8, §10.9 amount reading): amounts, dates, keywords, the check of the
model's extraction, the choice of policy and the checks that drop a value with a fixed note."""

from datetime import date

import pytest

from app.domain import claim_draft as CD
from app.domain.reading import amount_values, claim_type_of, product_of, read_dates

TODAY = date(2026, 12, 12)


@pytest.mark.parametrize(
    ("text", "values"),
    [
        ("repair cost ₹45,000 at the garage", {45_000}),
        ("about Rs. 12000 and INR 3,500", {12_000, 3_500}),
        ("bill of 1.5 lakh", {150_000}),
        ("cover of 5 lakhs, budget 8k", {500_000, 8_000}),
        ("a 1 crore house", {10_000_000}),
        ("happened on 2026-12-02 in 2025 style", set()),  # dates and years are not amounts
        ("claim CLM-1A2B3C4D for 900", set()),  # display numbers are not amounts; 900 is too small to be bare
        ("spent 25000 at hospital", {25_000}),
    ],
)
def test_AGT_014_amount_reading(text, values):
    assert amount_values(text) == values


def test_AGT_014_dates_and_keywords():
    assert read_dates("on 2026-12-02 and 05/12/2026", TODAY) == [date(2026, 12, 2), date(2026, 12, 5)]
    assert read_dates("it happened yesterday", TODAY) == [date(2026, 12, 11)]
    assert read_dates("the day before yesterday", TODAY) == [date(2026, 12, 10)]
    assert read_dates("31/02/2026 is not a date", TODAY) == []
    assert claim_type_of("my bike was stolen") == "THEFT"
    assert claim_type_of("admitted to hospital with fever") == "MEDICAL"
    assert claim_type_of("a car hit me from behind") == "ACCIDENT"
    assert claim_type_of("the roof has a leak") == "DAMAGE"
    assert claim_type_of("something happened") is None
    assert product_of("my car") == "AUTO" and product_of("our flat") == "HOME" and product_of("x") is None


def test_AGT_014_rules_extraction():
    got = CD.extract_rules("Yesterday someone rear-ended my car; the garage quoted ₹18,500 and towing 2,000.", TODAY)
    assert got == {"product_type": "AUTO", "claim_type": "ACCIDENT", "incident_date": "2026-12-11",
                   "claimed_amount_inr": 18_500}  # fmt: skip


def test_AGT_014_the_model_never_adds_a_value():
    message = "My phone was stolen on 2026-12-05, it cost ₹30,000."
    raw = {"product_type": "HOME", "claim_type": "THEFT", "incident_date": "2026-12-06", "claimed_amount_inr": 35_000}
    assert CD.check_model(raw, message, TODAY) == {
        "product_type": "HOME", "claim_type": "THEFT", "incident_date": None, "claimed_amount_inr": None,
    }  # fmt: skip
    ok = {"product_type": "BOAT", "claim_type": "FRAUD", "incident_date": "2026-12-05", "claimed_amount_inr": 30_000}
    assert CD.check_model(ok, message, TODAY) == {
        "product_type": None, "claim_type": None, "incident_date": "2026-12-05", "claimed_amount_inr": 30_000,
    }  # fmt: skip
    assert CD.check_model({"claimed_amount_inr": True}, message, TODAY)["claimed_amount_inr"] is None


AUTO = {"id": "p1", "policy_number": "POL-P1", "product_type": "AUTO", "status": "ACTIVE",
        "coverage_amount_inr": 100_000, "start_date": "2026-06-01", "end_date": "2027-05-31"}  # fmt: skip
HOME = {**AUTO, "id": "p2", "policy_number": "POL-P2", "product_type": "HOME"}


def test_AGT_014_policy_choice_and_checks():
    base = {"product_type": None, "claim_type": "THEFT", "incident_date": "2026-12-01", "claimed_amount_inr": 9_000}
    one = CD.build_draft(base, [AUTO], None, TODAY)
    assert (one["policy_id"], one["missing"], one["notes"]) == ("p1", [], [])
    two = CD.build_draft(base, [AUTO, HOME], None, TODAY)
    assert two["policy_id"] is None and two["missing"] == ["policy"] and two["notes"] == [CD.NOTE_CHOOSE_POLICY]
    by_product = CD.build_draft({**base, "product_type": "HOME"}, [AUTO, HOME], None, TODAY)
    assert by_product["policy_number"] == "POL-P2"
    not_active = CD.build_draft(base, [AUTO], {**HOME, "status": "CANCELLED"}, TODAY)
    assert not_active["policy_id"] is None and not_active["notes"] == [CD.NOTE_NOT_ACTIVE]

    future = CD.build_draft({**base, "incident_date": "2026-12-20"}, [AUTO], None, TODAY)
    assert future["incident_date"] is None and future["notes"] == [CD.NOTE_FUTURE]
    before = CD.build_draft({**base, "incident_date": "2026-05-01"}, [AUTO], None, TODAY)
    assert before["incident_date"] is None and before["notes"] == [CD.NOTE_OUTSIDE]
    over = CD.build_draft({**base, "claimed_amount_inr": 100_001}, [AUTO], None, TODAY)
    assert over["claimed_amount_inr"] is None and over["notes"] == [CD.NOTE_OVER_COVER]
    assert over["missing"] == ["claimed_amount_inr"]
    empty = CD.build_draft({"product_type": None, "claim_type": None, "incident_date": None,
                            "claimed_amount_inr": None}, [], None, TODAY)  # fmt: skip
    assert empty["missing"] == ["policy", "claim_type", "incident_date", "claimed_amount_inr"]


def test_AGT_014_policy_named_by_its_number():
    """With several ACTIVE policies of the same product, a POL- number in the message picks the policy."""
    a = {**AUTO, "id": "6a48f5ac-0000-4000-8000-000000000001", "policy_number": "POL-6A48F5AC"}
    b = {**AUTO, "id": "1b2c3d4e-0000-4000-8000-000000000002", "policy_number": "POL-1B2C3D4E"}
    base = {"product_type": "AUTO", "claim_type": "ACCIDENT", "incident_date": "2026-12-08",
            "claimed_amount_inr": 18_000}  # fmt: skip
    assert CD.policy_numbers_in("my policy is pol-6a48f5ac.") == {"POL-6A48F5AC"}

    named = CD.build_draft(base, [a, b], None, TODAY, "hit on 2026-12-08, ₹18,000, my policy is POL-6A48F5AC")
    assert (named["policy_number"], named["missing"], named["notes"]) == ("POL-6A48F5AC", [], [])
    unnamed = CD.build_draft(base, [a, b], None, TODAY, "hit on 2026-12-08, ₹18,000")
    assert unnamed["policy_id"] is None and unnamed["notes"] == [CD.NOTE_CHOOSE_POLICY]
    unknown = CD.build_draft(base, [a, b], None, TODAY, "my policy is POL-DEADBEEF")
    assert unknown["policy_id"] is None and unknown["notes"] == [CD.NOTE_NUMBER_UNKNOWN, CD.NOTE_CHOOSE_POLICY]
    only_one = CD.build_draft(base, [a], None, TODAY, "my policy is POL-DEADBEEF")  # still falls back, with the note
    assert only_one["policy_number"] == "POL-6A48F5AC" and only_one["notes"] == [CD.NOTE_NUMBER_UNKNOWN]
    given = CD.build_draft(base, [a, b], b, TODAY, "my policy is POL-6A48F5AC")  # the form's own choice wins
    assert given["policy_number"] == "POL-1B2C3D4E"
