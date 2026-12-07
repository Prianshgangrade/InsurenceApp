"""Double-entry postings (04 §4). Every business event is ONE txn_id with exactly one DEBIT and one CREDIT row of
the same full amount. Rows are only ever appended, inside the same DB transaction as the status change."""

from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime
from typing import Any

ACCOUNTS = ("CASH", "PREMIUM_REVENUE", "CLAIMS_EXPENSE")
DIRECTIONS = ("DEBIT", "CREDIT")
REF_TYPES = ("INVOICE", "PAYOUT")

# ref_type -> (debit account, credit account)
POSTING_RULES: dict[str, tuple[str, str]] = {
    "INVOICE": ("CASH", "PREMIUM_REVENUE"),  # invoice paid
    "PAYOUT": ("CLAIMS_EXPENSE", "CASH"),  # payout disbursed
}


def postings(
    ref_type: str, ref_id: str, amount_inr: int, *, now: datetime, new_id: Callable[[], str]
) -> list[dict[str, Any]]:
    """The two balanced rows for one event (no `seq`: the database assigns it on insert)."""
    if ref_type not in POSTING_RULES:
        raise ValueError(f"unknown ref_type {ref_type!r}")
    if not isinstance(amount_inr, int) or isinstance(amount_inr, bool) or amount_inr <= 0:
        raise ValueError("amount_inr must be a positive integer number of rupees")
    debit, credit = POSTING_RULES[ref_type]
    txn_id = new_id()
    return [
        {
            "id": new_id(),
            "txn_id": txn_id,
            "account": account,
            "direction": direction,
            "amount_inr": amount_inr,
            "ref_type": ref_type,
            "ref_id": ref_id,
            "created_at": now,
        }
        for account, direction in ((debit, "DEBIT"), (credit, "CREDIT"))
    ]


def balance_violations(entries: Iterable[Mapping[str, Any]]) -> list[str]:
    """Invariant check: per txn_id exactly one DEBIT and one CREDIT of equal amount; sum(DEBIT) == sum(CREDIT)
    overall. Returns human-readable violations (empty list = balanced)."""
    by_txn: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    totals = {"DEBIT": 0, "CREDIT": 0}
    for e in entries:
        by_txn[e["txn_id"]].append(e)
        totals[e["direction"]] += e["amount_inr"]
    problems: list[str] = []
    for txn, rows in by_txn.items():
        debits = [r for r in rows if r["direction"] == "DEBIT"]
        credits = [r for r in rows if r["direction"] == "CREDIT"]
        if len(debits) != 1 or len(credits) != 1 or len(rows) != 2:
            problems.append(f"txn {txn}: expected 1 DEBIT + 1 CREDIT, got {len(debits)} + {len(credits)}")
        elif debits[0]["amount_inr"] != credits[0]["amount_inr"]:
            problems.append(f"txn {txn}: DEBIT {debits[0]['amount_inr']} != CREDIT {credits[0]['amount_inr']}")
    if totals["DEBIT"] != totals["CREDIT"]:
        problems.append(f"sum(DEBIT) {totals['DEBIT']} != sum(CREDIT) {totals['CREDIT']}")
    return problems
