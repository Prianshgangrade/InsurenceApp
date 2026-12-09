"""Storage port. The service layer only knows these protocols; PostgreSQL is the production implementation
(repo/sql.py); tests/fakes.py holds an in-memory double with the same semantics.

Every read and write happens inside `Repository.transaction()` (one DB transaction, committed on normal exit,
rolled back on exception). `for_update=True` takes the row lock (`SELECT ... FOR UPDATE`, 01 §5) that serialises
pay / disburse / void on the same row.

Rows cross this boundary as plain dicts: ids are lowercase UUID strings, money is int rupees, timestamps are
tz-aware datetimes and `due_date` is a date. The ledger is append-only: there is deliberately NO method that
updates or deletes a ledger row (03 §5; the database trigger enforces the same).
"""

from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from app.domain.summary import Totals

Row = dict[str, Any]


@dataclass(frozen=True)
class InvoiceFilter:
    owner_user_id: str | None = None  # forced to the caller for CLIENT
    status: str | None = None
    policy_id: str | None = None


@dataclass(frozen=True)
class PayoutFilter:
    owner_user_id: str | None = None  # forced to the caller for CLIENT
    status: str | None = None
    claim_id: str | None = None


@dataclass(frozen=True)
class LedgerFilter:
    account: str | None = None
    ref_type: str | None = None
    ref_id: str | None = None


class Tx(Protocol):
    # invoices
    def get_invoice(self, invoice_id: str, *, for_update: bool = False) -> Row | None: ...

    def get_invoice_by_policy(self, policy_id: str, *, for_update: bool = False) -> Row | None: ...

    def insert_invoice(self, row: Row) -> bool:
        """False (and nothing written) when an invoice for row['policy_id'] already exists."""

    def set_invoice_paid(self, invoice_id: str, paid_at: datetime) -> None: ...

    def set_invoice_void(self, invoice_id: str) -> None: ...

    def set_invoice_synced(self, invoice_id: str) -> None: ...

    def list_invoices(self, flt: InvoiceFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        """-> (items newest first, total matching)."""

    def list_open_invoices_due(self, due_on_or_before: Any, limit: int) -> list[Row]:
        """OPEN invoices with due_date <= the date, due_date asc (then id), at most `limit` (02 §5, call R)."""

    # payments
    def insert_payment(self, row: Row) -> None: ...

    def get_succeeded_payment(self, invoice_id: str) -> Row | None: ...

    def list_payments(self, invoice_id: str) -> list[Row]: ...

    # payouts
    def get_payout(self, payout_id: str, *, for_update: bool = False) -> Row | None: ...

    def get_payout_by_claim(self, claim_id: str) -> Row | None: ...

    def insert_payout(self, row: Row) -> bool:
        """False (and nothing written) when a payout for row['claim_id'] already exists."""

    def set_payout_paid(self, payout_id: str, paid_at: datetime) -> None: ...

    def set_payout_synced(self, payout_id: str) -> None: ...

    def list_payouts(self, flt: PayoutFilter, page: int, page_size: int) -> tuple[list[Row], int]: ...

    # ledger (append-only)
    def append_ledger(self, entries: list[Row]) -> list[Row]:
        """Insert rows; returns them with their database-assigned `seq`."""

    def list_ledger(self, flt: LedgerFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        """-> (items seq desc, total matching)."""

    # summary
    def totals(self) -> Totals: ...


class Repository(Protocol):
    def ping(self) -> bool:
        """True iff the database answers. Must never raise."""

    def bootstrap(self) -> None:
        """Create the schema if missing (idempotent)."""

    def close(self) -> None: ...

    def transaction(self) -> AbstractContextManager[Tx]: ...
