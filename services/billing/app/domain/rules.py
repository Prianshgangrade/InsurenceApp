"""Pure billing rules (04 §4, 02 §5 pay/disburse semantics). No I/O: every function maps inputs to a decision or a
new row, so the state machines and decision tables are unit-tested directly.

Invoice:  OPEN -> PAID (payment) | OPEN -> VOID (policy cancelled while pending). PAID / VOID are terminal.
Payout:   PENDING -> PAID (admin disburse). PAID is terminal.
"""

import re
from collections.abc import Callable
from datetime import date, datetime, timedelta
from enum import StrEnum
from typing import Any

from app.domain.timeutil import utc_date
from app.errors import ApiError

DECLINED_TOKEN = "tok_declined"
TOKEN_PATTERN = r"^tok_[A-Za-z0-9_]+$"
_TOKEN_RE = re.compile(TOKEN_PATTERN)
DUE_DAYS = 14
CARD_DECLINED = "CARD_DECLINED"


# ---- invoices ------------------------------------------------------------------------------------------------
def due_date_for(created_at: datetime) -> date:
    """due_date = created date (UTC) + 14 days (informational, never enforced)."""
    return utc_date(created_at) + timedelta(days=DUE_DAYS)


def new_invoice(
    policy_id: str, owner_user_id: str, amount_inr: int, *, now: datetime, new_id: Callable[[], str]
) -> dict[str, Any]:
    return {
        "id": new_id(),
        "policy_id": policy_id,
        "owner_user_id": owner_user_id,
        "amount_inr": amount_inr,
        "status": "OPEN",
        "due_date": due_date_for(now),
        "paid_at": None,
        "policy_synced": False,
        "created_at": now,
    }


class VoidAction(StrEnum):
    VOID = "VOID"  # OPEN -> VOID
    ALREADY_VOID = "ALREADY_VOID"  # idempotent replay: 200, no change


def decide_void(status: str) -> VoidAction:
    if status == "OPEN":
        return VoidAction.VOID
    if status == "VOID":
        return VoidAction.ALREADY_VOID
    raise ApiError(409, "INVOICE_ALREADY_PAID", "The invoice has already been paid and cannot be voided")


class PayAction(StrEnum):
    CHARGE = "CHARGE"  # OPEN + good token: payment SUCCEEDED, invoice PAID, ledger pair, then sync Policy
    DECLINE = "DECLINE"  # OPEN + tok_declined: FAILED payment, invoice stays OPEN, 402
    RESYNC = "RESYNC"  # PAID + policy_synced=false: no new payment, retry Policy activation only


def decide_pay(status: str, policy_synced: bool, token: str) -> PayAction:
    """02 §5 pay semantics. State conflicts (409) win over the card outcome (402)."""
    if status == "VOID":
        raise ApiError(409, "INVOICE_NOT_PAYABLE", "This invoice has been voided and cannot be paid")
    if status == "PAID":
        if policy_synced:
            raise ApiError(409, "INVOICE_ALREADY_PAID", "This invoice has already been paid")
        return PayAction.RESYNC
    if status != "OPEN":  # defensive: the schema CHECK makes this unreachable
        raise ApiError(409, "INVALID_STATE_TRANSITION", f"Invoice in status {status} cannot be paid")
    return PayAction.DECLINE if token == DECLINED_TOKEN else PayAction.CHARGE


def is_valid_token(token: str) -> bool:
    return bool(_TOKEN_RE.match(token))


def token_last4(token: str) -> str:
    """Only the last 4 characters of a payment token are ever stored (04 §4, CLAUDE.md)."""
    return token[-4:]


def new_payment(
    invoice: dict[str, Any], token: str, *, succeeded: bool, now: datetime, new_id: Callable[[], str]
) -> dict[str, Any]:
    return {
        "id": new_id(),
        "invoice_id": invoice["id"],
        "amount_inr": invoice["amount_inr"],
        "status": "SUCCEEDED" if succeeded else "FAILED",
        "method_type": "CARD",
        "token_last4": token_last4(token),
        "failure_code": None if succeeded else CARD_DECLINED,
        "created_at": now,
    }


# ---- payouts -------------------------------------------------------------------------------------------------
def new_payout(
    claim_id: str, policy_id: str, owner_user_id: str, amount_inr: int, *, now: datetime, new_id: Callable[[], str]
) -> dict[str, Any]:
    return {
        "id": new_id(),
        "claim_id": claim_id,
        "policy_id": policy_id,
        "owner_user_id": owner_user_id,
        "amount_inr": amount_inr,
        "status": "PENDING",
        "paid_at": None,
        "claim_synced": False,
        "created_at": now,
    }


class DisburseAction(StrEnum):
    DISBURSE = "DISBURSE"  # PENDING: payout PAID + ledger pair, then sync Claims
    RESYNC = "RESYNC"  # PAID + claim_synced=false: retry Claims mark-paid only


def decide_disburse(status: str, claim_synced: bool) -> DisburseAction:
    if status == "PENDING":
        return DisburseAction.DISBURSE
    if status == "PAID":
        if claim_synced:
            raise ApiError(409, "PAYOUT_ALREADY_DISBURSED", "This payout has already been disbursed")
        return DisburseAction.RESYNC
    raise ApiError(409, "INVALID_STATE_TRANSITION", f"Payout in status {status} cannot be disbursed")
