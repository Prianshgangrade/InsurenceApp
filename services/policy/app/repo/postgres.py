"""PostgreSQL implementation of the storage port (03 §2) - SQLAlchemy 2.0 Core over psycopg 3 (sync).

Schema bootstrap: `migrations/001_init.sql` is applied at startup when the tables are missing (03), under a
transaction-scoped advisory lock so two instances starting together cannot race.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Any

from sqlalchemy import (
    BigInteger,
    Column,
    Connection,
    Date,
    Engine,
    Integer,
    MetaData,
    SmallInteger,
    Table,
    Text,
    and_,
    case,
    create_engine,
    func,
    or_,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, TIMESTAMP, UUID
from sqlalchemy.exc import IntegrityError
from sqlalchemy.sql.elements import ColumnElement

from app.domain.policy_rules import StatGroup
from app.repo.base import PlanFilter, PlanNameTaken, PolicyFilter, QuoteFilter

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"
INIT_SQL = MIGRATIONS_DIR / "001_init.sql"
PLANS_SQL = MIGRATIONS_DIR / "002_plans.sql"
_BOOTSTRAP_LOCK_KEY = 8_001_001  # arbitrary, constant per service

_metadata = MetaData()
_Uuid = UUID(as_uuid=False)
_Ts = TIMESTAMP(timezone=True)

quotes = Table(
    "quotes",
    _metadata,
    Column("id", _Uuid, primary_key=True),
    Column("owner_user_id", _Uuid, nullable=False),
    Column("status", Text, nullable=False),
    Column("product_type", Text, nullable=False),
    Column("applicant_age", SmallInteger, nullable=False),
    Column("prior_claims_count", SmallInteger, nullable=False),
    Column("coverage_amount_inr", BigInteger, nullable=False),
    Column("deductible_inr", BigInteger, nullable=False),
    Column("risk_attributes", JSONB, nullable=False),
    Column("assessment_id", _Uuid, nullable=False),
    Column("risk_score", SmallInteger, nullable=False),
    Column("risk_tier", Text, nullable=False),
    Column("decision", Text, nullable=False),
    Column("annual_premium_inr", BigInteger, nullable=True),
    Column("expires_at", _Ts, nullable=False),
    Column("created_at", _Ts, nullable=False),
)

policies = Table(
    "policies",
    _metadata,
    Column("id", _Uuid, primary_key=True),
    Column("quote_id", _Uuid, nullable=False),
    Column("owner_user_id", _Uuid, nullable=False),
    Column("product_type", Text, nullable=False),
    Column("status", Text, nullable=False),
    Column("coverage_amount_inr", BigInteger, nullable=False),
    Column("deductible_inr", BigInteger, nullable=False),
    Column("annual_premium_inr", BigInteger, nullable=False),
    Column("risk_score", SmallInteger, nullable=False),
    Column("risk_tier", Text, nullable=False),
    Column("invoice_id", _Uuid, nullable=False),
    Column("start_date", Date, nullable=True),
    Column("end_date", Date, nullable=True),
    Column("cancelled_at", _Ts, nullable=True),
    Column("cancel_reason", Text, nullable=True),
    Column("created_at", _Ts, nullable=False),
    Column("updated_at", _Ts, nullable=False),
)


plans = Table(
    "plans",
    _metadata,
    Column("id", _Uuid, primary_key=True),
    Column("product_type", Text, nullable=False),
    Column("name", Text, nullable=False),
    Column("tagline", Text, nullable=False),
    Column("description", Text, nullable=False),
    Column("min_coverage_inr", BigInteger, nullable=False),
    Column("max_coverage_inr", BigInteger, nullable=False),
    Column("indicative_rate_bps", Integer, nullable=False),
    Column("benefits", JSONB, nullable=False),
    Column("exclusions", JSONB, nullable=False),
    Column("tags", JSONB, nullable=False),
    Column("status", Text, nullable=False),
    Column("created_at", _Ts, nullable=False),
    Column("updated_at", _Ts, nullable=False),
)


def like_pattern(q: str) -> str:
    """Substring pattern for ILIKE ... ESCAPE '\\' with the user's backslash, % and _ taken literally."""
    return "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def migration_statements(sql: str) -> list[str]:
    """Split the migration file into statements (comment lines dropped; no `;` appears inside a statement)."""
    body = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
    return [s.strip() for s in body.split(";") if s.strip()]


def _quote_status_clause(flt: QuoteFilter) -> ColumnElement[bool] | None:
    if flt.status == "EXPIRED":
        return and_(quotes.c.status == "QUOTED", quotes.c.expires_at <= flt.now)
    if flt.status == "QUOTED":
        return and_(quotes.c.status == "QUOTED", quotes.c.expires_at > flt.now)
    if flt.status is not None:
        return quotes.c.status == flt.status
    return None


def _policy_status_clause(flt: PolicyFilter) -> ColumnElement[bool] | None:
    if flt.status == "EXPIRED":
        return and_(policies.c.status == "ACTIVE", policies.c.end_date < flt.today)
    if flt.status == "ACTIVE":
        return and_(policies.c.status == "ACTIVE", policies.c.end_date >= flt.today)
    if flt.status is not None:
        return policies.c.status == flt.status
    return None


def _plan_where(flt: PlanFilter) -> list[Any]:
    where: list[Any] = []
    if flt.product_type is not None:
        where.append(plans.c.product_type == flt.product_type)
    if flt.status is not None:
        where.append(plans.c.status == flt.status)
    if flt.tag is not None:
        where.append(plans.c.tags.contains([flt.tag]))  # jsonb @> '["tag"]'
    if flt.q:
        pattern = like_pattern(flt.q)
        in_tags = text(
            "EXISTS (SELECT 1 FROM jsonb_array_elements_text(plans.tags) AS t(v) WHERE t.v ILIKE :q ESCAPE '\\')"
        ).bindparams(q=pattern)
        where.append(
            or_(
                plans.c.name.ilike(pattern, escape="\\"),
                plans.c.tagline.ilike(pattern, escape="\\"),
                plans.c.description.ilike(pattern, escape="\\"),
                in_tags,
            )
        )
    return where


def _raise_if_name_clash(exc: IntegrityError) -> None:
    if "ux_plans_name" in str(exc.orig):
        raise PlanNameTaken from None


class PostgresTx:
    def __init__(self, conn: Connection):
        self.conn = conn

    def _one(self, table: Table, row_id: str, for_update: bool) -> dict[str, Any] | None:
        stmt = select(table).where(table.c.id == row_id)
        if for_update:
            stmt = stmt.with_for_update()
        row = self.conn.execute(stmt).mappings().first()
        return dict(row) if row is not None else None

    def _page(
        self, table: Table, where: list[ColumnElement[bool]], page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int]:
        total = self.conn.execute(select(func.count()).select_from(table).where(*where)).scalar_one()
        stmt = (
            select(table)
            .where(*where)
            .order_by(table.c.created_at.desc(), table.c.id.desc())
            .limit(page_size)
            .offset((page - 1) * page_size)
        )
        return [dict(r) for r in self.conn.execute(stmt).mappings()], int(total)

    # quotes
    def insert_quote(self, row: dict[str, Any]) -> None:
        self.conn.execute(quotes.insert().values(**row))

    def get_quote(self, quote_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        return self._one(quotes, quote_id, for_update)

    def set_quote_status(self, quote_id: str, status: str) -> None:
        self.conn.execute(quotes.update().where(quotes.c.id == quote_id).values(status=status))

    def list_quotes(self, flt: QuoteFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        where: list[ColumnElement[bool]] = []
        if flt.owner_user_id is not None:
            where.append(quotes.c.owner_user_id == flt.owner_user_id)
        if flt.product_type is not None:
            where.append(quotes.c.product_type == flt.product_type)
        if (clause := _quote_status_clause(flt)) is not None:
            where.append(clause)
        return self._page(quotes, where, page, page_size)

    # policies
    def insert_policy(self, row: dict[str, Any]) -> None:
        self.conn.execute(policies.insert().values(**row))

    def get_policy(self, policy_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        return self._one(policies, policy_id, for_update)

    def update_policy(self, policy_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        stmt = policies.update().where(policies.c.id == policy_id).values(**changes).returning(*policies.c)
        return dict(self.conn.execute(stmt).mappings().one())

    def list_policies(self, flt: PolicyFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        where: list[ColumnElement[bool]] = []
        if flt.owner_user_id is not None:
            where.append(policies.c.owner_user_id == flt.owner_user_id)
        if flt.product_type is not None:
            where.append(policies.c.product_type == flt.product_type)
        if (clause := _policy_status_clause(flt)) is not None:
            where.append(clause)
        return self._page(policies, where, page, page_size)

    def list_expiring_policies(self, today: date, end_on_or_before: date, limit: int) -> list[dict[str, Any]]:
        stmt = (
            select(policies)
            .where(policies.c.status == "ACTIVE", policies.c.end_date >= today, policies.c.end_date <= end_on_or_before)
            .order_by(policies.c.end_date, policies.c.id)
            .limit(limit)
        )
        return [dict(r) for r in self.conn.execute(stmt).mappings()]

    # plan catalog
    def insert_plan(self, row: dict[str, Any]) -> None:
        try:
            self.conn.execute(plans.insert().values(**row))
        except IntegrityError as exc:
            _raise_if_name_clash(exc)
            raise

    def get_plan(self, plan_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        return self._one(plans, plan_id, for_update)

    def update_plan(self, plan_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        stmt = plans.update().where(plans.c.id == plan_id).values(**changes).returning(*plans.c)
        try:
            return dict(self.conn.execute(stmt).mappings().one())
        except IntegrityError as exc:
            _raise_if_name_clash(exc)
            raise

    def plan_name_taken(self, product_type: str, name: str, exclude_id: str | None = None) -> bool:
        stmt = (
            select(func.count())
            .select_from(plans)
            .where(plans.c.product_type == product_type, func.lower(plans.c.name) == name.lower())
        )
        if exclude_id is not None:
            stmt = stmt.where(plans.c.id != exclude_id)
        return bool(self.conn.execute(stmt).scalar_one())

    def list_plans(self, flt: PlanFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        return self._page(plans, _plan_where(flt), page, page_size)

    def list_active_plans(self, product_type: str) -> list[dict[str, Any]]:
        stmt = select(plans).where(plans.c.product_type == product_type, plans.c.status == "ACTIVE")
        return [dict(r) for r in self.conn.execute(stmt).mappings()]

    def policy_stat_groups(self, today: date) -> list[StatGroup]:
        expired = case((and_(policies.c.status == "ACTIVE", policies.c.end_date < today), True), else_=False)
        stmt = select(
            policies.c.status,
            expired.label("expired"),
            policies.c.product_type,
            func.count().label("n"),
            func.coalesce(func.sum(policies.c.annual_premium_inr), 0).label("premium"),
        ).group_by(policies.c.status, expired, policies.c.product_type)
        return [
            StatGroup(r.status, bool(r.expired), r.product_type, int(r.n), int(r.premium))
            for r in self.conn.execute(stmt)
        ]


class PostgresRepository:
    def __init__(self, engine: Engine):
        self.engine = engine

    @classmethod
    def from_url(cls, url: str) -> "PostgresRepository":
        engine = create_engine(
            url,
            pool_pre_ping=True,
            pool_size=10,
            max_overflow=10,
            pool_timeout=5,
            connect_args={"connect_timeout": 2},
        )
        return cls(engine)

    def ping(self) -> bool:
        try:
            with self.engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            return True
        except Exception:
            return False

    def schema_present(self) -> bool:
        with self.engine.connect() as conn:
            row = conn.execute(
                text("SELECT to_regclass('public.quotes') IS NOT NULL AND to_regclass('public.policies') IS NOT NULL")
            ).scalar_one()
        return bool(row)

    def bootstrap(self) -> bool:
        with self.engine.begin() as conn:
            conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _BOOTSTRAP_LOCK_KEY})
            applied = False
            for missing_sql, sql_file in (
                ("to_regclass('public.quotes') IS NULL OR to_regclass('public.policies') IS NULL", INIT_SQL),
                ("to_regclass('public.plans') IS NULL", PLANS_SQL),
            ):
                if conn.execute(text(f"SELECT {missing_sql}")).scalar_one():
                    for statement in migration_statements(sql_file.read_text(encoding="utf-8")):
                        conn.exec_driver_sql(statement)
                    applied = True
            return applied

    def close(self) -> None:
        self.engine.dispose()

    @contextmanager
    def transaction(self) -> Iterator[PostgresTx]:
        with self.engine.begin() as conn:
            yield PostgresTx(conn)
