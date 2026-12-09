"""PostgreSQL implementation of the storage port (SQLAlchemy 2.0 Core + psycopg 3). Owns `billing_db` only.

Bootstrap applies `migrations/001_init.sql` when any schema object is missing (03 §5); the script itself is
idempotent and runs under a transaction-scoped advisory lock so two starting instances cannot race.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    Connection,
    Date,
    DateTime,
    Engine,
    MetaData,
    Table,
    Text,
    Uuid,
    create_engine,
    func,
    select,
    text,
    update,
)
from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.domain.summary import Totals
from app.repo.base import InvoiceFilter, LedgerFilter, PayoutFilter, Row

MIGRATION_FILE = Path(__file__).resolve().parents[2] / "migrations" / "001_init.sql"
_BOOTSTRAP_LOCK_KEY = 0x42494C4C  # "BILL"
TABLES = ("invoices", "payments", "payouts", "ledger_entries")
TRIGGER = "trg_ledger_entries_immutable"

_md = MetaData()
_id = Uuid(as_uuid=False)
_ts = DateTime(timezone=True)

invoices = Table(
    "invoices",
    _md,
    Column("id", _id, primary_key=True),
    Column("policy_id", _id, nullable=False),
    Column("owner_user_id", _id, nullable=False),
    Column("amount_inr", BigInteger, nullable=False),
    Column("status", Text, nullable=False),
    Column("due_date", Date, nullable=False),
    Column("paid_at", _ts),
    Column("policy_synced", Boolean, nullable=False),
    Column("created_at", _ts, nullable=False),
)
payments = Table(
    "payments",
    _md,
    Column("id", _id, primary_key=True),
    Column("invoice_id", _id, nullable=False),
    Column("amount_inr", BigInteger, nullable=False),
    Column("status", Text, nullable=False),
    Column("method_type", Text, nullable=False),
    Column("token_last4", Text, nullable=False),
    Column("failure_code", Text),
    Column("created_at", _ts, nullable=False),
)
payouts = Table(
    "payouts",
    _md,
    Column("id", _id, primary_key=True),
    Column("claim_id", _id, nullable=False),
    Column("policy_id", _id, nullable=False),
    Column("owner_user_id", _id, nullable=False),
    Column("amount_inr", BigInteger, nullable=False),
    Column("status", Text, nullable=False),
    Column("paid_at", _ts),
    Column("claim_synced", Boolean, nullable=False),
    Column("created_at", _ts, nullable=False),
)
ledger_entries = Table(
    "ledger_entries",
    _md,
    Column("seq", BigInteger, primary_key=True, autoincrement=True),
    Column("id", _id, nullable=False),
    Column("txn_id", _id, nullable=False),
    Column("account", Text, nullable=False),
    Column("direction", Text, nullable=False),
    Column("amount_inr", BigInteger, nullable=False),
    Column("ref_type", Text, nullable=False),
    Column("ref_id", _id, nullable=False),
    Column("created_at", _ts, nullable=False),
)


def _row(r: Any) -> Row | None:
    return dict(r._mapping) if r is not None else None


def _page(conn: Connection, table: Table, where: list[Any], order: list[Any], page: int, page_size: int):
    total = conn.execute(select(func.count()).select_from(table).where(*where)).scalar_one()
    stmt = select(table).where(*where).order_by(*order).limit(page_size).offset((page - 1) * page_size)
    return [dict(r._mapping) for r in conn.execute(stmt)], int(total)


class SqlTx:
    def __init__(self, conn: Connection) -> None:
        self.conn = conn

    def _one(self, table: Table, column: str, value: str, for_update: bool) -> Row | None:
        stmt = select(table).where(table.c[column] == value)
        if for_update:
            stmt = stmt.with_for_update()
        return _row(self.conn.execute(stmt).first())

    # ---- invoices ----------------------------------------------------------------------------------------
    def get_invoice(self, invoice_id: str, *, for_update: bool = False) -> Row | None:
        return self._one(invoices, "id", invoice_id, for_update)

    def get_invoice_by_policy(self, policy_id: str, *, for_update: bool = False) -> Row | None:
        return self._one(invoices, "policy_id", policy_id, for_update)

    def insert_invoice(self, row: Row) -> bool:
        stmt = pg_insert(invoices).values(**row).on_conflict_do_nothing(index_elements=["policy_id"])
        return self.conn.execute(stmt.returning(invoices.c.id)).first() is not None

    def set_invoice_paid(self, invoice_id: str, paid_at: datetime) -> None:
        self.conn.execute(
            update(invoices)
            .where(invoices.c.id == invoice_id, invoices.c.status == "OPEN")
            .values(status="PAID", paid_at=paid_at)
        )

    def set_invoice_void(self, invoice_id: str) -> None:
        self.conn.execute(
            update(invoices).where(invoices.c.id == invoice_id, invoices.c.status == "OPEN").values(status="VOID")
        )

    def set_invoice_synced(self, invoice_id: str) -> None:
        self.conn.execute(
            update(invoices).where(invoices.c.id == invoice_id, invoices.c.status == "PAID").values(policy_synced=True)
        )

    def list_invoices(self, flt: InvoiceFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        where = []
        if flt.owner_user_id is not None:
            where.append(invoices.c.owner_user_id == flt.owner_user_id)
        if flt.status is not None:
            where.append(invoices.c.status == flt.status)
        if flt.policy_id is not None:
            where.append(invoices.c.policy_id == flt.policy_id)
        return _page(self.conn, invoices, where, [invoices.c.created_at.desc(), invoices.c.id.desc()], page, page_size)

    def list_open_invoices_due(self, due_on_or_before: Any, limit: int) -> list[Row]:
        stmt = (
            select(invoices)
            .where(invoices.c.status == "OPEN", invoices.c.due_date <= due_on_or_before)
            .order_by(invoices.c.due_date, invoices.c.id)
            .limit(limit)
        )
        return [dict(r._mapping) for r in self.conn.execute(stmt)]

    # ---- payments ----------------------------------------------------------------------------------------
    def insert_payment(self, row: Row) -> None:
        self.conn.execute(payments.insert().values(**row))

    def get_succeeded_payment(self, invoice_id: str) -> Row | None:
        stmt = (
            select(payments)
            .where(payments.c.invoice_id == invoice_id, payments.c.status == "SUCCEEDED")
            .order_by(payments.c.created_at)
        )
        return _row(self.conn.execute(stmt).first())

    def list_payments(self, invoice_id: str) -> list[Row]:
        stmt = select(payments).where(payments.c.invoice_id == invoice_id).order_by(payments.c.created_at)
        return [dict(r._mapping) for r in self.conn.execute(stmt)]

    # ---- payouts -----------------------------------------------------------------------------------------
    def get_payout(self, payout_id: str, *, for_update: bool = False) -> Row | None:
        return self._one(payouts, "id", payout_id, for_update)

    def get_payout_by_claim(self, claim_id: str) -> Row | None:
        return self._one(payouts, "claim_id", claim_id, False)

    def insert_payout(self, row: Row) -> bool:
        stmt = pg_insert(payouts).values(**row).on_conflict_do_nothing(index_elements=["claim_id"])
        return self.conn.execute(stmt.returning(payouts.c.id)).first() is not None

    def set_payout_paid(self, payout_id: str, paid_at: datetime) -> None:
        self.conn.execute(
            update(payouts)
            .where(payouts.c.id == payout_id, payouts.c.status == "PENDING")
            .values(status="PAID", paid_at=paid_at)
        )

    def set_payout_synced(self, payout_id: str) -> None:
        self.conn.execute(
            update(payouts).where(payouts.c.id == payout_id, payouts.c.status == "PAID").values(claim_synced=True)
        )

    def list_payouts(self, flt: PayoutFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        where = []
        if flt.owner_user_id is not None:
            where.append(payouts.c.owner_user_id == flt.owner_user_id)
        if flt.status is not None:
            where.append(payouts.c.status == flt.status)
        if flt.claim_id is not None:
            where.append(payouts.c.claim_id == flt.claim_id)
        return _page(self.conn, payouts, where, [payouts.c.created_at.desc(), payouts.c.id.desc()], page, page_size)

    # ---- ledger (append-only) ----------------------------------------------------------------------------
    def append_ledger(self, entries: list[Row]) -> list[Row]:
        out = []
        for entry in entries:  # one statement per row keeps seq order == posting order (DEBIT before CREDIT)
            seq = self.conn.execute(
                ledger_entries.insert().values(**entry).returning(ledger_entries.c.seq)
            ).scalar_one()
            out.append({**entry, "seq": int(seq)})
        return out

    def list_ledger(self, flt: LedgerFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        where = []
        if flt.account is not None:
            where.append(ledger_entries.c.account == flt.account)
        if flt.ref_type is not None:
            where.append(ledger_entries.c.ref_type == flt.ref_type)
        if flt.ref_id is not None:
            where.append(ledger_entries.c.ref_id == flt.ref_id)
        return _page(self.conn, ledger_entries, where, [ledger_entries.c.seq.desc()], page, page_size)

    # ---- summary -----------------------------------------------------------------------------------------
    def totals(self) -> Totals:
        ledger = self.conn.execute(
            text(
                "SELECT"
                " COALESCE(SUM(amount_inr) FILTER (WHERE account = 'PREMIUM_REVENUE' AND direction = 'CREDIT'), 0),"
                " COALESCE(SUM(amount_inr) FILTER (WHERE account = 'CLAIMS_EXPENSE' AND direction = 'DEBIT'), 0)"
                " FROM ledger_entries"
            )
        ).one()
        pending = self.conn.execute(
            text("SELECT COALESCE(SUM(amount_inr), 0) FROM payouts WHERE status = 'PENDING'")
        ).scalar_one()
        open_ = self.conn.execute(
            text("SELECT COALESCE(SUM(amount_inr), 0) FROM invoices WHERE status = 'OPEN'")
        ).scalar_one()
        return Totals(
            premiums_collected_inr=int(ledger[0]),
            claims_paid_inr=int(ledger[1]),
            pending_payouts_inr=int(pending),
            open_invoices_inr=int(open_),
        )


class SqlRepository:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    @classmethod
    def from_url(cls, url: str) -> "SqlRepository":
        engine = create_engine(
            url,
            pool_pre_ping=True,
            pool_timeout=5,
            connect_args={"connect_timeout": 2, "application_name": "billing-service"},
        )
        return cls(engine)

    def ping(self) -> bool:
        try:
            with self.engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            return True
        except Exception:
            return False

    @staticmethod
    def schema_complete(conn: Connection) -> bool:
        tables_ok = all(
            conn.execute(text("SELECT to_regclass(:name) IS NOT NULL"), {"name": name}).scalar_one() for name in TABLES
        )
        trigger_ok = conn.execute(
            text("SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = :name AND NOT tgisinternal)"),
            {"name": TRIGGER},
        ).scalar_one()
        return bool(tables_ok and trigger_ok)

    def bootstrap(self) -> bool:
        """Apply migrations/001_init.sql if any object is missing. Returns True when the script was applied."""
        with self.engine.begin() as conn:
            conn.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _BOOTSTRAP_LOCK_KEY})
            if self.schema_complete(conn):
                return False
            # Raw DB-API cursor, no parameters: psycopg runs the multi-statement script as-is (no %-escaping).
            cursor = conn.connection.cursor()
            try:
                cursor.execute(MIGRATION_FILE.read_text(encoding="utf-8"))
            finally:
                cursor.close()
            return True

    def close(self) -> None:
        self.engine.dispose()

    @contextmanager
    def transaction(self) -> Iterator[SqlTx]:
        with self.engine.begin() as conn:
            yield SqlTx(conn)
