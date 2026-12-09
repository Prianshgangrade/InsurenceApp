"""Fraud watch (04 §10.10). Pure: warning signs of one claim from its policy, its owner's other claims and its
assessment. Details are fixed sentences over numbers and dates; the claim's text never appears."""

from datetime import date, datetime
from typing import Any

from app.domain.facts import display_number, inr

EARLY_DAYS = 30
NEAR_PCT = 90
FREQUENT_WINDOW_DAYS = 90
FREQUENT_MIN = 2
LATE_DAYS = 30
NO_SIGNS = "No warning signs found."


def _d(value: str) -> date:
    return date.fromisoformat(value[:10])


def _ts(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def level_of(score: int) -> str:
    return "LOW" if score < 25 else "MEDIUM" if score < 50 else "HIGH"


def fraud_signals(
    claim: dict[str, Any], coverage: dict[str, Any] | None, owner_claims: list[dict[str, Any]],
    assessment: dict[str, Any] | None,
) -> list[dict[str, Any]]:  # fmt: skip
    out: list[dict[str, Any]] = []

    def add(code: str, points: int, detail: str) -> None:
        out.append({"code": code, "points": points, "detail": detail})

    incident = _d(claim["incident_date"])
    filed = _ts(claim["created_at"])
    snapshot = claim["policy_snapshot"]
    start = (coverage or {}).get("start_date")
    if start and 0 <= (incident - _d(start)).days < EARLY_DAYS:
        add("EARLY_CLAIM", 25, f"The incident ({incident}) was {(incident - _d(start)).days} days after the policy "
                               f"started ({start}).")  # fmt: skip
    cover = snapshot["coverage_amount_inr"]
    if cover > 0 and claim["claimed_amount_inr"] * 100 >= cover * NEAR_PCT:
        pct = claim["claimed_amount_inr"] * 100 // cover
        claimed = inr(claim["claimed_amount_inr"])
        add("NEAR_COVERAGE_LIMIT", 20, f"The claimed {claimed} is {pct}% of the {inr(cover)} cover.")
    others = [c for c in owner_claims if c["id"] != claim["id"]]
    recent = [c for c in others if 0 <= (filed - _ts(c["created_at"])).days < FREQUENT_WINDOW_DAYS
              and _ts(c["created_at"]) <= filed]  # fmt: skip
    if len(recent) >= FREQUENT_MIN:
        add("FREQUENT_CLAIMS", 20, f"The owner filed {len(recent)} other claims in the 90 days before this one.")
    twin = next(
        (c for c in others if c["incident_date"] == claim["incident_date"] and c["claim_type"] == claim["claim_type"]),
        None,
    )
    if twin is not None:
        add("DUPLICATE_INCIDENT", 30, f"Another claim ({display_number('CLM', twin['id'])}) has the same incident "
                                      f"date ({incident}) and type.")  # fmt: skip
    late = (filed.date() - incident).days
    if late > LATE_DAYS:
        add("LATE_REPORT", 10, f"Filed {late} days after the incident ({incident}).")
    if assessment and assessment.get("state") == "READY":
        verdict = assessment.get("verdict")
        if verdict == "NOT_ELIGIBLE":
            add("ASSESSMENT_NOT_ELIGIBLE", 25, "The document assessment recommends NOT_ELIGIBLE.")
        elif verdict == "NEEDS_REVIEW":
            add("ASSESSMENT_NEEDS_REVIEW", 10, "The document assessment recommends NEEDS_REVIEW.")
    codes = {w.get("code") for w in (assessment or {}).get("warnings") or []}
    if "AMOUNT_NOT_SUPPORTED" in codes:
        add("AMOUNT_NOT_SUPPORTED", 15, "The documents do not support the claimed amount.")
    if codes & {"MISSING_DOCUMENTS", "DOCUMENT_NEEDS_ATTENTION"}:
        add("DOCUMENT_PROBLEMS", 10, "Documents are missing or need attention.")
    if "INJECTION_SUSPECTED" in codes:
        add("INJECTION_SUSPECTED", 30, "The claim text looks like an attempt to instruct the AI system.")
    return out


def score_of(signals: list[dict[str, Any]]) -> int:
    return min(100, sum(s["points"] for s in signals))


def template_explanation(signals: list[dict[str, Any]]) -> str:
    if not signals:
        return NO_SIGNS
    return "Warning signs: " + " ".join(s["detail"] for s in signals)


def facts_payload(claim: dict[str, Any], coverage: dict[str, Any] | None, signals: list[dict[str, Any]]) -> dict:
    """What the explaining model sees (and what its text is guarded against): numbers, amounts, dates, codes."""
    return {
        "claim": {
            "number": display_number("CLM", claim["id"]),
            "product_type": claim["policy_snapshot"]["product_type"],
            "claim_type": claim["claim_type"],
            "incident_date": claim["incident_date"],
            "filed_on": claim["created_at"][:10],
            "claimed_amount_inr": claim["claimed_amount_inr"],
            "coverage_amount_inr": claim["policy_snapshot"]["coverage_amount_inr"],
            "policy_start_date": (coverage or {}).get("start_date"),
        },
        "signals": signals,
    }
