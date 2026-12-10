"""The claim filing helper's rules (04 §10.8). Pure: extraction by keywords, the check of the model's extraction, the
choice of policy and the checks that drop a value with a fixed note."""

import re
from datetime import date
from typing import Any

from app.domain.reading import amount_values, claim_type_of, product_of, read_amounts, read_dates

CLAIM_TYPES = ("ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER")
PRODUCTS = ("AUTO", "HEALTH", "HOME")
FIELDS = ("policy", "claim_type", "incident_date", "claimed_amount_inr")

NOTE_CHOOSE_POLICY = "Choose the policy this claim is for."
NOTE_NOT_ACTIVE = "That policy is not active, so a claim cannot be filed on it."
NOTE_FUTURE = "The date you gave is in the future, so it was left out."
NOTE_OUTSIDE = "The date you gave is outside the policy's cover period, so it was left out."
NOTE_OVER_COVER = "The amount is more than the policy's cover, so it was left out."
NOTE_NUMBER_UNKNOWN = "The policy number you gave is not one of your active policies."

_POLICY_NUMBER = re.compile(r"\bPOL-([0-9A-F]{8})\b", re.IGNORECASE)


def policy_numbers_in(message: str) -> set[str]:
    """The POL- display numbers the client wrote (normalised to upper case)."""
    return {f"POL-{m.upper()}" for m in _POLICY_NUMBER.findall(message)}


def _number_of(policy: dict[str, Any]) -> str:
    return policy.get("policy_number") or "POL-" + policy["id"].replace("-", "")[:8].upper()


def extract_rules(message: str, today: date) -> dict[str, Any]:
    amounts = read_amounts(message)
    dates = read_dates(message, today)
    return {
        "product_type": product_of(message),
        "claim_type": claim_type_of(message),
        "incident_date": dates[0].isoformat() if dates else None,
        "claimed_amount_inr": max((a.value for a in amounts), default=None),
    }


def check_model(raw: dict[str, Any], message: str, today: date) -> dict[str, Any]:
    """Keep only what the message itself supports (04 §10.8): the model never adds a value."""
    allowed_dates = {d.isoformat() for d in read_dates(message, today)}
    amount = raw.get("claimed_amount_inr")
    incident = raw.get("incident_date")
    return {
        "product_type": raw.get("product_type") if raw.get("product_type") in PRODUCTS else None,
        "claim_type": raw.get("claim_type") if raw.get("claim_type") in CLAIM_TYPES else None,
        "incident_date": incident if isinstance(incident, str) and incident in allowed_dates else None,
        "claimed_amount_inr": amount
        if isinstance(amount, int) and not isinstance(amount, bool) and amount in amount_values(message)
        else None,
    }


def choose_policy(
    active: list[dict[str, Any]], given: dict[str, Any] | None, product: str | None, named: set[str] | None = None
) -> tuple[dict[str, Any] | None, list[str]]:
    if given is not None:
        if given.get("status") != "ACTIVE":
            return None, [NOTE_NOT_ACTIVE]
        return given, []
    notes: list[str] = []
    if named:
        matches = [p for p in active if _number_of(p) in named]
        if len(matches) == 1:
            return matches[0], []
        if not matches:
            notes.append(NOTE_NUMBER_UNKNOWN)
    if len(active) == 1:
        return active[0], notes
    of_product = [p for p in active if p.get("product_type") == product] if product else []
    if len(of_product) == 1:
        return of_product[0], notes
    return None, [*notes, NOTE_CHOOSE_POLICY]


def build_draft(
    extracted: dict[str, Any],
    active: list[dict[str, Any]],
    given: dict[str, Any] | None,
    today: date,
    message: str = "",
) -> dict[str, Any]:
    """-> the ClaimDraft fields policy_id, policy_number, claim_type, incident_date, claimed_amount_inr, missing,
    notes (description, drafter and pii_removed are added by the caller)."""
    policy, notes = choose_policy(active, given, extracted.get("product_type"), policy_numbers_in(message))
    incident = extracted.get("incident_date")
    amount = extracted.get("claimed_amount_inr")
    if incident is not None:
        if incident > today.isoformat():
            incident, notes = None, [*notes, NOTE_FUTURE]
        elif policy is not None and not (
            (policy.get("start_date") or "9999") <= incident <= (policy.get("end_date") or "0000")
        ):
            incident, notes = None, [*notes, NOTE_OUTSIDE]
    if amount is not None:
        if amount < 1:
            amount = None
        elif policy is not None and amount > policy["coverage_amount_inr"]:
            amount, notes = None, [*notes, NOTE_OVER_COVER]
    values = {
        "policy": policy,
        "claim_type": extracted.get("claim_type"),
        "incident_date": incident,
        "claimed_amount_inr": amount,
    }
    return {
        "policy_id": policy["id"] if policy else None,
        "policy_number": policy.get("policy_number") if policy else None,
        "claim_type": values["claim_type"],
        "incident_date": incident,
        "claimed_amount_inr": amount,
        "missing": [f for f in FIELDS if values[f] is None],
        "notes": notes,
    }
