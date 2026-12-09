"""AGT-020: the copilot's pure decision (04 §10.11): limits per product (inclusive), nothing payable, the assessment,
the fraud level, the owner's standing, WAIT cases (never approve on missing information), all reasons collected."""

from datetime import UTC, datetime

import pytest

from app.domain.copilot import LIMITS_INR, approval_note, copilot_decision
from tests.conftest import ALICE_ID, CLM_A, POL_A, assessment, claim

NOW = datetime(2026, 12, 12, 10, 0, tzinfo=UTC)
LOW = {"level": "LOW", "score": 0}


def small(product="HEALTH", amount=4_000, deductible=0, created="2026-12-12T09:00:00.000Z"):
    snapshot = {"product_type": product, "coverage_amount_inr": 300_000, "deductible_inr": deductible}
    return claim(CLM_A, ALICE_ID, POL_A, status="SUBMITTED", claimed_amount_inr=amount, policy_snapshot=snapshot,
                 created_at=created)  # fmt: skip


def test_AGT_020_approves_only_when_everything_is_clear():
    d = copilot_decision(small(), assessment(CLM_A), LOW, "ACTIVE", NOW)
    assert (d.action, d.approved_amount_inr, d.reasons) == ("APPROVE", 4_000, [])
    with_deductible = copilot_decision(small(amount=4_000, deductible=1_000), assessment(CLM_A), LOW, "ACTIVE", NOW)
    assert with_deductible.approved_amount_inr == 3_000  # max payable, 04 §3.2


@pytest.mark.parametrize(("product", "limit"), sorted(LIMITS_INR.items()))
def test_AGT_020_limits_are_inclusive_per_product(product, limit):
    assert LIMITS_INR == {"AUTO": 5_000, "HEALTH": 25_000, "HOME": 50_000}
    at = copilot_decision(small(product, limit), assessment(CLM_A), LOW, "ACTIVE", NOW)
    assert at.action == "APPROVE"
    over = copilot_decision(small(product, limit + 1), None, None, None, NOW)
    assert (over.action, over.reasons) == ("LEAVE", ["OVER_LIMIT"])  # decided at once, nothing else needed


def test_AGT_020_reasons_and_waits():
    assert copilot_decision(small(amount=5_000, deductible=5_000), None, None, None, NOW).reasons == ["NOTHING_PAYABLE"]
    assert copilot_decision(small(), None, LOW, "ACTIVE", NOW).action == "WAIT"  # young claim, no assessment yet
    old = small(created="2026-12-10T09:00:00.000Z")
    assert copilot_decision(old, None, LOW, "ACTIVE", NOW).reasons == ["NO_ASSESSMENT"]
    assert copilot_decision(small(), assessment(CLM_A, state="RUNNING"), LOW, "ACTIVE", NOW).action == "WAIT"
    assert copilot_decision(small(), assessment(CLM_A), None, "ACTIVE", NOW).action == "WAIT"  # no fraud report
    assert copilot_decision(small(), assessment(CLM_A), LOW, None, NOW).action == "WAIT"  # standing unknown
    many = copilot_decision(
        small(), assessment(CLM_A, verdict="NEEDS_REVIEW", warnings=[{"code": "NO_MODEL", "message": "x"}]),
        {"level": "MEDIUM", "score": 30}, "BANNED", NOW,
    )  # fmt: skip
    assert (many.action, many.reasons) == ("LEAVE", ["NOT_ELIGIBLE", "ASSESSMENT_WARNINGS", "FRAUD_RISK",
                                                      "USER_BANNED"])  # fmt: skip
    failed = copilot_decision(small(), assessment(CLM_A, state="FAILED", verdict=None), LOW, "ACTIVE", NOW)
    assert failed.reasons == ["ASSESSMENT_FAILED"]


def test_AGT_020_the_note():
    assert approval_note("HEALTH", 4_000, 25_000) == (
        "Approved automatically by the admin copilot: HEALTH claim of ₹4,000 is within the ₹25,000 limit, the "
        "assessment is ELIGIBLE with no warnings and the fraud check is LOW."
    )
