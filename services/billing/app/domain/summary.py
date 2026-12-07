"""BillingSummary arithmetic (04 §4). Inputs are integer-rupee aggregates; net may be negative."""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class Totals:
    premiums_collected_inr: int  # sum of CREDIT PREMIUM_REVENUE
    claims_paid_inr: int  # sum of DEBIT CLAIMS_EXPENSE
    pending_payouts_inr: int  # sum of payouts PENDING
    open_invoices_inr: int  # sum of invoices OPEN


def summarize(t: Totals) -> dict[str, int]:
    return {
        "premiums_collected_inr": t.premiums_collected_inr,
        "claims_paid_inr": t.claims_paid_inr,
        "pending_payouts_inr": t.pending_payouts_inr,
        "open_invoices_inr": t.open_invoices_inr,
        "net_position_inr": t.premiums_collected_inr - t.claims_paid_inr,
    }


def totals_from_rows(
    ledger: Iterable[Mapping[str, Any]], invoices: Iterable[Mapping[str, Any]], payouts: Iterable[Mapping[str, Any]]
) -> Totals:
    """Reference implementation over plain rows (used by the in-memory repository and as the test oracle)."""
    entries = list(ledger)
    return Totals(
        premiums_collected_inr=sum(
            e["amount_inr"] for e in entries if e["account"] == "PREMIUM_REVENUE" and e["direction"] == "CREDIT"
        ),
        claims_paid_inr=sum(
            e["amount_inr"] for e in entries if e["account"] == "CLAIMS_EXPENSE" and e["direction"] == "DEBIT"
        ),
        pending_payouts_inr=sum(p["amount_inr"] for p in payouts if p["status"] == "PENDING"),
        open_invoices_inr=sum(i["amount_inr"] for i in invoices if i["status"] == "OPEN"),
    )
