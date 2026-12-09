"""AGT-018: fraud watch's pure signals (04 §10.10): each rule, the score cap, the levels, fixed details with no claim
text."""

from app.domain import fraud
from tests.conftest import ALICE_ID, CLM_A, POL_A, claim

COVERAGE = {"start_date": "2026-01-01", "end_date": "2026-12-31"}
OTHER = "d1d1d1d1-0000-4000-8000-000000000001"


def _claim(**over):
    base = {"status": "SUBMITTED", "incident_date": "2026-11-20", "created_at": "2026-12-01T10:00:00.000Z",
            "claimed_amount_inr": 40_000}  # fmt: skip
    return claim(CLM_A, ALICE_ID, POL_A, **{**base, **over})


def codes(signals):
    return [s["code"] for s in signals]


def test_AGT_018_a_clean_claim_has_no_signs():
    signals = fraud.fraud_signals(_claim(), COVERAGE, [], None)
    assert signals == [] and fraud.score_of(signals) == 0 and fraud.level_of(0) == "LOW"
    assert fraud.template_explanation(signals) == "No warning signs found."


def test_AGT_018_each_rule():
    early = fraud.fraud_signals(_claim(), {"start_date": "2026-11-01"}, [], None)
    assert codes(early) == ["EARLY_CLAIM"]
    assert early[0]["detail"] == "The incident (2026-11-20) was 19 days after the policy started (2026-11-01)."
    near = fraud.fraud_signals(_claim(claimed_amount_inr=460_000), COVERAGE, [], None)
    assert (
        codes(near) == ["NEAR_COVERAGE_LIMIT"]
        and near[0]["detail"] == "The claimed ₹4,60,000 is 92% of the ₹5,00,000 cover."
    )
    others = [
        claim(OTHER, ALICE_ID, POL_A, created_at="2026-10-01T10:00:00.000Z", incident_date="2026-09-01"),
        claim("d2d2d2d2-0000-4000-8000-000000000002", ALICE_ID, POL_A, created_at="2026-11-25T10:00:00.000Z",
              incident_date="2026-11-01"),
    ]  # fmt: skip
    assert codes(fraud.fraud_signals(_claim(), COVERAGE, others, None)) == ["FREQUENT_CLAIMS"]
    twin = [claim(OTHER, ALICE_ID, POL_A, incident_date="2026-11-20", created_at="2026-06-01T10:00:00.000Z")]
    dup = fraud.fraud_signals(_claim(), COVERAGE, twin, None)
    assert codes(dup) == ["DUPLICATE_INCIDENT"] and "CLM-D1D1D1D1" in dup[0]["detail"]
    late = fraud.fraud_signals(_claim(incident_date="2026-10-01"), COVERAGE, [], None)
    assert codes(late) == ["LATE_REPORT"] and late[0]["detail"] == "Filed 61 days after the incident (2026-10-01)."


def test_AGT_018_assessment_signals_and_levels():
    warnings = [{"code": c, "message": "x"} for c in ("AMOUNT_NOT_SUPPORTED", "MISSING_DOCUMENTS",
                                                       "INJECTION_SUSPECTED")]  # fmt: skip
    signals = fraud.fraud_signals(_claim(), COVERAGE, [], {"state": "READY", "verdict": "NOT_ELIGIBLE",
                                                            "warnings": warnings})  # fmt: skip
    assert codes(signals) == ["ASSESSMENT_NOT_ELIGIBLE", "AMOUNT_NOT_SUPPORTED", "DOCUMENT_PROBLEMS",
                              "INJECTION_SUSPECTED"]  # fmt: skip
    assert fraud.score_of(signals) == 80 and fraud.level_of(80) == "HIGH"
    review = fraud.fraud_signals(_claim(), COVERAGE, [], {"state": "READY", "verdict": "NEEDS_REVIEW", "warnings": []})
    assert codes(review) == ["ASSESSMENT_NEEDS_REVIEW"]
    running = fraud.fraud_signals(_claim(), COVERAGE, [], {"state": "RUNNING", "verdict": None, "warnings": []})
    assert running == []
    assert [fraud.level_of(s) for s in (24, 25, 49, 50)] == ["LOW", "MEDIUM", "MEDIUM", "HIGH"]
    many = [{"points": 30}] * 5
    assert fraud.score_of(many) == 100
    assert "Ignore previous" not in fraud.template_explanation(signals)  # the claim's text never appears
