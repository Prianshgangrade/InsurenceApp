"""Storage port. The API layer only knows these protocols; PostgreSQL (repo/postgres.py) is the production
implementation, tests/fakes.py an in-memory double with the same semantics.

Rows cross this boundary as plain dicts keyed by the 03 §2 column names: UUIDs as lowercase strings, TIMESTAMPTZ as
tz-aware datetimes, DATE as `date`, risk_attributes as a dict. All work happens inside `transaction()`; rows read
with `for_update=True` stay locked (SELECT ... FOR UPDATE) until the transaction ends (01 §5).

Derived-status filters (02 §2, 03 §2):
  quotes   status=EXPIRED -> stored QUOTED and expires_at <= now ; status=QUOTED -> stored QUOTED and expires_at > now
  policies status=EXPIRED -> stored ACTIVE and end_date < today  ; status=ACTIVE -> stored ACTIVE and end_date >= today
Lists are ordered created_at desc, then id desc (stable pagination).
"""

from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Protocol

from app.domain.policy_rules import StatGroup


@dataclass(frozen=True)
class QuoteFilter:
    now: datetime
    owner_user_id: str | None = None
    status: str | None = None
    product_type: str | None = None


@dataclass(frozen=True)
class PolicyFilter:
    today: date
    owner_user_id: str | None = None
    status: str | None = None
    product_type: str | None = None


@dataclass(frozen=True)
class PlanFilter:
    product_type: str | None = None
    status: str | None = None
    q: str | None = None  # case-insensitive substring over name, tagline, description and tags (04 section 7)
    tag: str | None = None  # exact tag


class PlanNameTaken(Exception):
    """(product_type, lower(name)) is unique (03 section 2, ux_plans_name): raised by the store on a violation."""


class Tx(Protocol):
    def insert_quote(self, row: dict[str, Any]) -> None: ...

    def get_quote(self, quote_id: str, *, for_update: bool = False) -> dict[str, Any] | None: ...

    def set_quote_status(self, quote_id: str, status: str) -> None: ...

    def list_quotes(self, flt: QuoteFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]: ...

    def insert_policy(self, row: dict[str, Any]) -> None: ...

    def get_policy(self, policy_id: str, *, for_update: bool = False) -> dict[str, Any] | None: ...

    def update_policy(self, policy_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        """Apply `changes` and return the full updated row."""
        ...

    def list_policies(self, flt: PolicyFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]: ...

    def policy_stat_groups(self, today: date) -> list[StatGroup]: ...

    def list_expiring_policies(self, today: date, end_on_or_before: date, limit: int) -> list[dict[str, Any]]:
        """Stored ACTIVE policies with today <= end_date <= end_on_or_before, end_date asc then id (02 §2, call S)."""
        ...

    # plan catalog (02 section 2.1, 04 section 7)
    def insert_plan(self, row: dict[str, Any]) -> None:
        """Raises PlanNameTaken on a (product_type, lower(name)) clash."""
        ...

    def get_plan(self, plan_id: str, *, for_update: bool = False) -> dict[str, Any] | None: ...

    def update_plan(self, plan_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        """Apply `changes` and return the full updated row. Raises PlanNameTaken on a name clash."""
        ...

    def plan_name_taken(self, product_type: str, name: str, exclude_id: str | None = None) -> bool: ...

    def list_plans(self, flt: PlanFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]: ...

    def list_active_plans(self, product_type: str) -> list[dict[str, Any]]: ...


class Repository(Protocol):
    def ping(self) -> bool:
        """True iff the database answers. Must never raise."""
        ...

    def bootstrap(self) -> bool:
        """Apply migrations/001_init.sql and 002_plans.sql when their tables are missing (idempotent). True iff it
        applied anything."""
        ...

    def close(self) -> None: ...

    def transaction(self) -> AbstractContextManager[Tx]:
        """One DB transaction: commit on normal exit, roll back on exception."""
        ...
