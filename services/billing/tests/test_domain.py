"""Unit tests for the pure domain layer (app/domain): decision tables, postings, summary math, serialization.
Each test name carries the feature id whose acceptance criterion it pins down."""

import itertools
from datetime import UTC, date, datetime

import pytest

from app.domain.ledger import POSTING_RULES, balance_violations, postings
from app.domain.rules import (
    DisburseAction,
    PayAction,
    VoidAction,
    decide_disburse,
    decide_pay,
    decide_void,
    due_date_for,
    is_valid_token,
    new_invoice,
    new_payment,
    new_payout,
    token_last4,
)
from app.domain.serialize import display_number, invoice_out, ledger_out, payout_out
from app.domain.summary import Totals, summarize, totals_from_rows
from app.domain.timeutil import to_iso
from app.errors import ApiError

NOW = datetime(2026, 12, 1, 23, 59, 59, 999000, tzinfo=UTC)
_counter = itertools.count(1)


def seq_id() -> str:
    return f"{next(_counter):08x}-0000-4000-8000-000000000000"


def raises(code: str, status: int, fn, *args):
    with pytest.raises(ApiError) as info:
        fn(*args)
    assert (info.value.status_code, info.value.code) == (status, code)


# ---- BIL-004: invoice creation -----------------------------------------------------------------------------------
def test_BIL_004_due_date_is_created_utc_date_plus_14_days():
    assert due_date_for(NOW) == date(2026, 12, 15)
    assert due_date_for(datetime(2026, 12, 31, 0, 0, tzinfo=UTC)) == date(2027, 1, 14)


def test_BIL_004_new_invoice_is_open_unsynced_and_unpaid():
    row = new_invoice("p", "o", 6_000, now=NOW, new_id=lambda: "i")
    assert row == {
        "id": "i",
        "policy_id": "p",
        "owner_user_id": "o",
        "amount_inr": 6_000,
        "status": "OPEN",
        "due_date": date(2026, 12, 15),
        "paid_at": None,
        "policy_synced": False,
        "created_at": NOW,
    }


# ---- BIL-005: void decision table --------------------------------------------------------------------------------
def test_BIL_005_void_decision_table():
    assert decide_void("OPEN") is VoidAction.VOID
    assert decide_void("VOID") is VoidAction.ALREADY_VOID
    raises("INVOICE_ALREADY_PAID", 409, decide_void, "PAID")


# ---- BIL-007/008/009/010: pay decision table ---------------------------------------------------------------------
@pytest.mark.parametrize(
    ("status", "synced", "token", "expected"),
    [
        ("OPEN", False, "tok_visa", PayAction.CHARGE),
        ("OPEN", False, "tok_declined", PayAction.DECLINE),
        ("PAID", False, "tok_visa", PayAction.RESYNC),
        ("PAID", False, "tok_declined", PayAction.RESYNC),  # the card is not charged again on a resync
    ],
)
def test_BIL_007_BIL_008_BIL_010_pay_decision_table(status, synced, token, expected):
    assert decide_pay(status, synced, token) is expected


@pytest.mark.parametrize(
    ("status", "synced", "code"),
    [("VOID", False, "INVOICE_NOT_PAYABLE"), ("PAID", True, "INVOICE_ALREADY_PAID")],
)
@pytest.mark.parametrize("token", ["tok_visa", "tok_declined"])
def test_BIL_009_pay_state_conflicts_win_over_card_outcome(status, synced, code, token):
    raises(code, 409, decide_pay, status, synced, token)


@pytest.mark.parametrize(
    ("token", "ok"),
    [
        ("tok_visa", True),
        ("tok_declined", True),
        ("tok_A_9_z", True),
        ("tok_", False),
        ("bad token!", False),
        ("tok_with space", False),
        ("TOK_visa", False),
        ("tok-visa", False),
        ("", False),
    ],
)
def test_BIL_009_token_format(token, ok):
    assert is_valid_token(token) is ok


def test_BIL_008_only_last4_of_token_is_kept_and_decline_code_set():
    inv = new_invoice("p", "o", 6_000, now=NOW, new_id=lambda: "i")
    failed = new_payment(inv, "tok_declined", succeeded=False, now=NOW, new_id=lambda: "pay")
    assert token_last4("tok_declined") == "ined"
    assert failed["token_last4"] == "ined" and "tok_declined" not in str(failed)
    assert (failed["status"], failed["failure_code"], failed["amount_inr"]) == ("FAILED", "CARD_DECLINED", 6_000)
    ok = new_payment(inv, "tok_visa", succeeded=True, now=NOW, new_id=lambda: "pay2")
    assert (ok["status"], ok["failure_code"], ok["token_last4"]) == ("SUCCEEDED", None, "visa")


# ---- BIL-012/014/015: payouts --------------------------------------------------------------------------------------
def test_BIL_012_new_payout_is_pending_and_unsynced():
    row = new_payout("c", "p", "o", 140_000, now=NOW, new_id=lambda: "x")
    assert (row["status"], row["paid_at"], row["claim_synced"], row["amount_inr"]) == ("PENDING", None, False, 140_000)


def test_BIL_014_BIL_015_disburse_decision_table():
    assert decide_disburse("PENDING", False) is DisburseAction.DISBURSE
    assert decide_disburse("PAID", False) is DisburseAction.RESYNC
    raises("PAYOUT_ALREADY_DISBURSED", 409, decide_disburse, "PAID", True)


# ---- ledger postings (BIL-007, BIL-014, BIL-018) -------------------------------------------------------------------
def test_BIL_007_invoice_paid_posts_debit_cash_credit_premium_revenue():
    rows = postings("INVOICE", "inv", 6_000, now=NOW, new_id=seq_id)
    assert [(r["direction"], r["account"], r["amount_inr"], r["ref_type"], r["ref_id"]) for r in rows] == [
        ("DEBIT", "CASH", 6_000, "INVOICE", "inv"),
        ("CREDIT", "PREMIUM_REVENUE", 6_000, "INVOICE", "inv"),
    ]
    assert rows[0]["txn_id"] == rows[1]["txn_id"] and rows[0]["id"] != rows[1]["id"]


def test_BIL_014_payout_disbursed_posts_debit_claims_expense_credit_cash():
    rows = postings("PAYOUT", "po", 140_000, now=NOW, new_id=seq_id)
    assert [(r["direction"], r["account"]) for r in rows] == [("DEBIT", "CLAIMS_EXPENSE"), ("CREDIT", "CASH")]
    assert {r["txn_id"] for r in rows} == {rows[0]["txn_id"]}


@pytest.mark.parametrize("bad", [0, -5, 1.5, True, "100"])
def test_BIL_018_postings_reject_non_positive_or_non_integer_amounts(bad):
    with pytest.raises(ValueError):
        postings("INVOICE", "inv", bad, now=NOW, new_id=seq_id)


def test_BIL_018_balance_checker_accepts_balanced_and_flags_every_violation():
    good = postings("INVOICE", "a", 6_000, now=NOW, new_id=seq_id) + postings("PAYOUT", "b", 9, now=NOW, new_id=seq_id)
    assert balance_violations(good) == []
    lopsided = [dict(good[0]), {**good[1], "amount_inr": 5_999}]
    assert any("DEBIT 6000 != CREDIT 5999" in p for p in balance_violations(lopsided))
    one_sided = [good[0]]
    assert any("expected 1 DEBIT + 1 CREDIT" in p for p in balance_violations(one_sided))
    two_debits = [good[0], {**good[1], "direction": "DEBIT"}]
    assert balance_violations(two_debits)
    assert set(POSTING_RULES) == {"INVOICE", "PAYOUT"}


# ---- BIL-017: summary -----------------------------------------------------------------------------------------------
def test_BIL_017_summary_formula_and_negative_net():
    out = summarize(Totals(19_125, 140_000, 5_000, 20_250))
    assert out == {
        "premiums_collected_inr": 19_125,
        "claims_paid_inr": 140_000,
        "pending_payouts_inr": 5_000,
        "open_invoices_inr": 20_250,
        "net_position_inr": -120_875,
    }


def test_BIL_017_totals_from_rows_uses_only_the_specified_accounts():
    ledger = postings("INVOICE", "a", 6_000, now=NOW, new_id=seq_id) + postings(
        "PAYOUT", "b", 1_000, now=NOW, new_id=seq_id
    )
    invoices = [
        {"status": "OPEN", "amount_inr": 7},
        {"status": "PAID", "amount_inr": 6_000},
        {"status": "VOID", "amount_inr": 3},
    ]
    payouts = [{"status": "PENDING", "amount_inr": 11}, {"status": "PAID", "amount_inr": 1_000}]
    assert totals_from_rows(ledger, invoices, payouts) == Totals(6_000, 1_000, 11, 7)


# ---- BIL-006 / BIL-013: serialization --------------------------------------------------------------------------------
def test_BIL_006_BIL_013_display_numbers_are_prefix_plus_first_8_hex_uppercase():
    assert display_number("INV", "df778734-0792-4cab-835a-e15e4c6f364e") == "INV-DF778734"
    assert display_number("PAY", "7c574807-c976-414f-a1d4-b3ecd14986c6") == "PAY-7C574807"


def test_BIL_006_invoice_out_shape_hides_storage_fields():
    inv = new_invoice("p", "o", 6_000, now=NOW, new_id=lambda: "abcdef12-0000-4000-8000-000000000000")
    out = invoice_out(inv)
    assert out["invoice_number"] == "INV-ABCDEF12"
    assert out["currency"] == "INR"
    assert out["due_date"] == "2026-12-15"
    assert out["created_at"] == "2026-12-01T23:59:59.999Z"
    assert set(out) == {
        "id", "invoice_number", "policy_id", "owner_user_id", "amount_inr", "currency", "status",
        "due_date", "paid_at", "policy_synced", "created_at",
    }  # fmt: skip


def test_BIL_013_payout_out_shape():
    row = new_payout("c", "p", "o", 5, now=NOW, new_id=lambda: "0badcafe-0000-4000-8000-000000000000")
    out = payout_out(row)
    assert out["payout_number"] == "PAY-0BADCAFE" and out["currency"] == "INR" and out["paid_at"] is None


def test_BIL_016_ledger_out_shape():
    entry = {**postings("INVOICE", "r", 5, now=NOW, new_id=seq_id)[0], "seq": 7}
    out = ledger_out(entry)
    assert out["seq"] == 7 and out["created_at"] == to_iso(NOW)
    assert set(out) == {"id", "seq", "txn_id", "account", "direction", "amount_inr", "ref_type", "ref_id", "created_at"}
