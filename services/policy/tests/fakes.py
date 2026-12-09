"""Test doubles.

InMemoryRepository - same semantics as repo/postgres.py: derived-status filters, created_at/id desc ordering,
    transactions that roll back on exception, row locking (one global lock held for the whole transaction, which is
    at least as strict as SELECT ... FOR UPDATE), and the 03 §2 CHECK / UNIQUE / FK constraints.

FakePeers - in-process HTTP emulations of Underwriting, Billing and Notify behind an httpx.MockTransport, returning
    the exact 02 shapes. The REAL clients in app/clients run against them, so header forwarding, timeouts and
    failure mapping are exercised end to end. Each fake has a `mode` to inject failures.
"""

import copy
import json
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

from app.domain.policy_rules import StatGroup
from app.repo.base import PlanFilter, PlanNameTaken, PolicyFilter, QuoteFilter


class IntegrityError(Exception):
    """Stands in for a Postgres constraint violation."""


# ------------------------------------------------------------------------------------------------ repository
def check_quote_row(r: dict[str, Any]) -> None:
    """The CHECK constraints of `quotes` (03 §2)."""
    rules = [
        r["status"] in ("QUOTED", "DECLINED", "CONVERTED"),
        r["product_type"] in ("AUTO", "HEALTH", "HOME"),
        18 <= r["applicant_age"] <= 99,
        0 <= r["prior_claims_count"] <= 10,
        r["coverage_amount_inr"] > 0,
        r["deductible_inr"] >= 0,
        isinstance(r["risk_attributes"], dict),
        0 <= r["risk_score"] <= 100,
        r["risk_tier"] in ("LOW", "MEDIUM", "HIGH", "VERY_HIGH"),
        r["decision"] in ("APPROVED", "DECLINED"),
        r["annual_premium_inr"] is None or r["annual_premium_inr"] > 0,
        (r["decision"] == "DECLINED") == (r["annual_premium_inr"] is None),
        r["decision"] == "APPROVED" or r["status"] == "DECLINED",
        r["expires_at"] is not None and r["created_at"] is not None,
    ]
    if not all(rules):
        raise IntegrityError(f"quotes check violation: {r}")


def check_policy_row(r: dict[str, Any]) -> None:
    """The CHECK constraints of `policies` (03 §2)."""
    rules = [
        r["product_type"] in ("AUTO", "HEALTH", "HOME"),
        r["status"] in ("PENDING_PAYMENT", "ACTIVE", "CANCELLED"),
        r["coverage_amount_inr"] > 0,
        r["deductible_inr"] >= 0,
        r["annual_premium_inr"] is not None and r["annual_premium_inr"] > 0,
        (r["start_date"] is None) == (r["end_date"] is None),
        r["end_date"] is None or r["end_date"] == r["start_date"] + timedelta(days=364),
        r["invoice_id"] is not None,
    ]
    if not all(rules):
        raise IntegrityError(f"policies check violation: {r}")


def check_plan_row(r: dict[str, Any]) -> None:
    """The CHECK constraints of `plans` (03 section 2)."""
    rules = [
        r["product_type"] in ("AUTO", "HEALTH", "HOME"),
        r["min_coverage_inr"] > 0,
        r["min_coverage_inr"] < r["max_coverage_inr"],
        10 <= r["indicative_rate_bps"] <= 2000,
        isinstance(r["benefits"], list) and isinstance(r["exclusions"], list) and isinstance(r["tags"], list),
        r["status"] in ("ACTIVE", "ARCHIVED"),
    ]
    if not all(rules):
        raise IntegrityError(f"plans check violation: {r}")


def _ordered(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(rows, key=lambda d: (d["created_at"], d["id"]), reverse=True)


def _page(rows: list[dict[str, Any]], page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
    ordered = _ordered(rows)
    start = (page - 1) * page_size
    return [copy.deepcopy(d) for d in ordered[start : start + page_size]], len(ordered)


class InMemoryTx:
    def __init__(self, repo: "InMemoryRepository"):
        self.repo = repo

    def insert_quote(self, row: dict[str, Any]) -> None:
        if row["id"] in self.repo.quotes:
            raise IntegrityError("duplicate quote id")
        check_quote_row(row)
        self.repo.quotes[row["id"]] = copy.deepcopy(row)

    def get_quote(self, quote_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        row = self.repo.quotes.get(quote_id)
        return copy.deepcopy(row) if row is not None else None

    def set_quote_status(self, quote_id: str, status: str) -> None:
        row = {**self.repo.quotes[quote_id], "status": status}
        check_quote_row(row)
        self.repo.quotes[quote_id] = row

    def list_quotes(self, flt: QuoteFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        def keep(q: dict[str, Any]) -> bool:
            if flt.owner_user_id is not None and q["owner_user_id"] != flt.owner_user_id:
                return False
            if flt.product_type is not None and q["product_type"] != flt.product_type:
                return False
            if flt.status == "EXPIRED":
                return q["status"] == "QUOTED" and q["expires_at"] <= flt.now
            if flt.status == "QUOTED":
                return q["status"] == "QUOTED" and q["expires_at"] > flt.now
            return flt.status is None or q["status"] == flt.status

        return _page([q for q in self.repo.quotes.values() if keep(q)], page, page_size)

    def insert_policy(self, row: dict[str, Any]) -> None:
        if row["id"] in self.repo.policies:
            raise IntegrityError("duplicate policy id")
        if row["quote_id"] not in self.repo.quotes:
            raise IntegrityError("policies.quote_id references a missing quote")
        if any(p["quote_id"] == row["quote_id"] for p in self.repo.policies.values()):
            raise IntegrityError("policies.quote_id must be unique")
        check_policy_row(row)
        self.repo.policies[row["id"]] = copy.deepcopy(row)

    def get_policy(self, policy_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        row = self.repo.policies.get(policy_id)
        return copy.deepcopy(row) if row is not None else None

    def update_policy(self, policy_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        row = {**self.repo.policies[policy_id], **copy.deepcopy(changes)}
        check_policy_row(row)
        self.repo.policies[policy_id] = row
        return copy.deepcopy(row)

    def list_policies(self, flt: PolicyFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        def keep(p: dict[str, Any]) -> bool:
            if flt.owner_user_id is not None and p["owner_user_id"] != flt.owner_user_id:
                return False
            if flt.product_type is not None and p["product_type"] != flt.product_type:
                return False
            if flt.status == "EXPIRED":
                return p["status"] == "ACTIVE" and p["end_date"] < flt.today
            if flt.status == "ACTIVE":
                return p["status"] == "ACTIVE" and p["end_date"] >= flt.today
            return flt.status is None or p["status"] == flt.status

        return _page([p for p in self.repo.policies.values() if keep(p)], page, page_size)

    def list_expiring_policies(self, today, end_on_or_before, limit: int) -> list[dict[str, Any]]:
        rows = [
            p
            for p in self.repo.policies.values()
            if p["status"] == "ACTIVE" and p["end_date"] is not None and today <= p["end_date"] <= end_on_or_before
        ]
        return [dict(p) for p in sorted(rows, key=lambda p: (p["end_date"], p["id"]))[:limit]]

    # plan catalog
    def _name_clash(self, product_type: str, name: str, exclude_id: str | None) -> bool:
        return any(
            p["product_type"] == product_type and p["name"].lower() == name.lower() and p["id"] != exclude_id
            for p in self.repo.plans.values()
        )

    def insert_plan(self, row: dict[str, Any]) -> None:
        if row["id"] in self.repo.plans:
            raise IntegrityError("duplicate plan id")
        check_plan_row(row)
        if self._name_clash(row["product_type"], row["name"], None):
            raise PlanNameTaken
        self.repo.plans[row["id"]] = copy.deepcopy(row)

    def get_plan(self, plan_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
        row = self.repo.plans.get(plan_id)
        return copy.deepcopy(row) if row is not None else None

    def update_plan(self, plan_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        row = {**self.repo.plans[plan_id], **copy.deepcopy(changes)}
        check_plan_row(row)
        if self._name_clash(row["product_type"], row["name"], plan_id):
            raise PlanNameTaken
        self.repo.plans[plan_id] = row
        return copy.deepcopy(row)

    def plan_name_taken(self, product_type: str, name: str, exclude_id: str | None = None) -> bool:
        return self._name_clash(product_type, name, exclude_id)

    def list_plans(self, flt: PlanFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        def keep(p: dict[str, Any]) -> bool:
            if flt.product_type is not None and p["product_type"] != flt.product_type:
                return False
            if flt.status is not None and p["status"] != flt.status:
                return False
            if flt.tag is not None and flt.tag not in p["tags"]:
                return False
            if flt.q:
                needle = flt.q.lower()
                haystack = [p["name"], p["tagline"], p["description"], *p["tags"]]
                return any(needle in h.lower() for h in haystack)
            return True

        return _page([p for p in self.repo.plans.values() if keep(p)], page, page_size)

    def list_active_plans(self, product_type: str) -> list[dict[str, Any]]:
        return [
            copy.deepcopy(p)
            for p in self.repo.plans.values()
            if p["product_type"] == product_type and p["status"] == "ACTIVE"
        ]

    def policy_stat_groups(self, today: date) -> list[StatGroup]:
        groups: dict[tuple[str, bool, str], list[int]] = {}
        for p in self.repo.policies.values():
            expired = p["status"] == "ACTIVE" and p["end_date"] < today
            acc = groups.setdefault((p["status"], expired, p["product_type"]), [0, 0])
            acc[0] += 1
            acc[1] += p["annual_premium_inr"]
        return [StatGroup(s, e, prod, n, prem) for (s, e, prod), (n, prem) in groups.items()]


class InMemoryRepository:
    def __init__(self) -> None:
        self.quotes: dict[str, dict[str, Any]] = {}
        self.policies: dict[str, dict[str, Any]] = {}
        self.plans: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()
        self.bootstrap_calls = 0
        self.closed = False

    def ping(self) -> bool:
        return True

    def bootstrap(self) -> bool:
        self.bootstrap_calls += 1
        return self.bootstrap_calls == 1

    def close(self) -> None:
        self.closed = True

    @contextmanager
    def transaction(self) -> Iterator[InMemoryTx]:
        with self._lock:
            snapshot = copy.deepcopy((self.quotes, self.policies, self.plans))
            try:
                yield InMemoryTx(self)
            except BaseException:
                self.quotes, self.policies, self.plans = snapshot
                raise


# ------------------------------------------------------------------------------------------------ peers
UW_URL = "http://underwriting.test"
BILLING_URL = "http://billing.test"
NOTIFY_URL = "http://notify.test"

BASE_RATE_BPS = {"AUTO": 120, "HEALTH": 180, "HOME": 35}


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def score_input(q: dict[str, Any]) -> tuple[int, list[dict[str, Any]]]:
    """04 §1.2 reference scoring (test double only - Policy itself never scores)."""
    age = q["applicant_age"]
    age_pts = 15 if age <= 24 else 5 if age <= 34 else 0 if age <= 54 else 8 if age <= 64 else 15
    factors = [
        {"code": "BASE", "points": 20},
        {"code": "AGE", "points": age_pts},
        {"code": "PRIOR_CLAIMS", "points": 6 * min(q["prior_claims_count"], 5)},
    ]
    ra = q["risk_attributes"]
    if q["product_type"] == "AUTO":
        v, m = ra["vehicle_age_years"], ra["annual_mileage"]
        factors.append({"code": "VEHICLE_AGE", "points": 0 if v <= 2 else 3 if v <= 9 else 8})
        factors.append({"code": "ANNUAL_MILEAGE", "points": 0 if m <= 10_000 else 5 if m <= 20_000 else 10})
    elif q["product_type"] == "HEALTH":
        b = ra["bmi"]
        factors.append({"code": "SMOKER", "points": 20 if ra["smoker"] else 0})
        factors.append(
            {"code": "BMI", "points": 5 if b < 18.5 else 0 if b < 25 else 5 if b < 30 else 10 if b < 35 else 15}
        )
    else:
        a = ra["property_age_years"]
        factors.append({"code": "PROPERTY_AGE", "points": 0 if a <= 10 else 5 if a <= 30 else 10})
        factors.append({"code": "FLOOD_ZONE", "points": 15 if ra["flood_zone"] else 0})
    return min(100, sum(f["points"] for f in factors)), factors


def assess(q: dict[str, Any]) -> dict[str, Any]:
    score, factors = score_input(q)
    tier, mult = (
        ("LOW", 10_000)
        if score < 40
        else ("MEDIUM", 12_500)
        if score < 60
        else ("HIGH", 16_000)
        if score < 80
        else ("VERY_HIGH", None)
    )
    premium = breakdown = None
    if mult is not None:
        ratio = q["deductible_inr"] * 10_000 // q["coverage_amount_inr"]
        ded = 11_000 if ratio < 100 else 10_000 if ratio < 500 else 9_000
        num = BASE_RATE_BPS[q["product_type"]] * q["coverage_amount_inr"] * mult * ded
        den = 10**12
        premium = (2 * num + den) // (2 * den)
        breakdown = {
            "base_rate_bps": BASE_RATE_BPS[q["product_type"]],
            "tier_multiplier_bps": mult,
            "deductible_factor_bps": ded,
        }
    return {
        "score": score,
        "factors": factors,
        "risk_tier": tier,
        "decision": "DECLINED" if mult is None else "APPROVED",
        "annual_premium_inr": premium,
        "premium_breakdown": breakdown,
    }


def _json(status: int, body: Any) -> httpx.Response:
    return httpx.Response(status, json=body)


def _err(status: int, code: str, message: str, details: list[dict[str, str]] | None = None) -> httpx.Response:
    body: dict[str, Any] = {"error": {"code": code, "message": message}}
    if details:
        body["error"]["details"] = details
    return _json(status, body)


def _failure(mode: str, request: httpx.Request) -> httpx.Response | None:
    """Shared failure modes: down / timeout / error500 / garbage / html / teapot404."""
    if mode == "down":
        raise httpx.ConnectError("connection refused", request=request)
    if mode == "timeout":
        raise httpx.ReadTimeout("timed out", request=request)
    if mode == "error500":
        return _err(500, "INTERNAL_ERROR", "Internal server error")
    if mode == "garbage":
        return _json(201, {"unexpected": True})
    if mode == "html":
        return httpx.Response(200, text="<html>oops</html>")
    if mode == "notfound":
        return _err(404, "NOT_FOUND", "Route not found")
    return None


class FakeUnderwriting:
    def __init__(self) -> None:
        self.mode = "ok"
        self.requests: list[httpx.Request] = []
        self.delay_s = 0.0

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.method != "POST" or request.url.path != "/internal/assessments":
            return _err(404, "NOT_FOUND", "Route not found")
        if (resp := _failure(self.mode, request)) is not None:
            return resp
        if self.mode == "reject422":
            return _err(
                422, "VALIDATION_ERROR", "Request validation failed", [{"field": "bmi", "issue": "from underwriting"}]
            )
        body = json.loads(request.content)
        quote_input = {k: v for k, v in body.items() if k != "requested_by_user_id"}
        result = assess(quote_input)
        return _json(
            201,
            {
                "id": str(uuid.uuid4()),
                "requested_by_user_id": body["requested_by_user_id"],
                "input": quote_input,
                "risk_score": result["score"],
                "risk_tier": result["risk_tier"],
                "decision": result["decision"],
                "factors": result["factors"],
                "annual_premium_inr": result["annual_premium_inr"],
                "premium_breakdown": result["premium_breakdown"],
                "created_at": _iso(datetime.now(UTC)),
            },
        )


class FakeBilling:
    """Invoices keyed by policy_id (idempotency key, 02 §5)."""

    def __init__(self) -> None:
        self.create_mode = "ok"
        self.void_mode = "ok"
        self.invoices: dict[str, dict[str, Any]] = {}
        self.requests: list[httpx.Request] = []
        self.delay_s = 0.0
        self._lock = threading.Lock()

    def mark_paid(self, policy_id: str, paid_at: str = "2026-12-01T10:00:00.000Z", synced: bool = False) -> dict:
        inv = self.invoices[policy_id]
        inv.update(status="PAID", paid_at=paid_at, policy_synced=synced)
        return inv

    def invoice_for(self, policy_id: str) -> dict[str, Any]:
        return self.invoices[policy_id]

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.delay_s:
            time.sleep(self.delay_s)
        body = json.loads(request.content) if request.content else {}
        if request.method == "POST" and request.url.path == "/internal/invoices":
            if (resp := _failure(self.create_mode, request)) is not None:
                return resp
            if self.create_mode == "conflict":
                return _err(409, "INVOICE_ALREADY_PAID", "Invoice already paid")
            if self.create_mode == "wrong_policy":
                return _json(201, {**self._new_invoice(body), "policy_id": str(uuid.uuid4())})
            with self._lock:
                existing = self.invoices.get(body["policy_id"])
                if existing is not None:
                    return _json(200, existing)
                inv = self._new_invoice(body)
                self.invoices[body["policy_id"]] = inv
                return _json(201, inv)
        if request.method == "POST" and request.url.path == "/internal/invoices/void":
            if (resp := _failure(self.void_mode, request)) is not None:
                return resp
            inv = self.invoices.get(body["policy_id"])
            if inv is None:
                return _err(404, "NOT_FOUND", "Invoice not found")
            if inv["status"] == "PAID":
                return _err(409, "INVOICE_ALREADY_PAID", "The invoice has already been paid")
            inv["status"] = "VOID"
            return _json(200, inv)
        return _err(404, "NOT_FOUND", "Route not found")

    @staticmethod
    def _new_invoice(body: dict[str, Any]) -> dict[str, Any]:
        inv_id = str(uuid.uuid4())
        now = datetime.now(UTC)
        return {
            "id": inv_id,
            "invoice_number": f"INV-{inv_id.replace('-', '')[:8].upper()}",
            "policy_id": body["policy_id"],
            "owner_user_id": body["owner_user_id"],
            "amount_inr": body["amount_inr"],
            "currency": "INR",
            "status": "OPEN",
            "due_date": (now.date() + timedelta(days=14)).isoformat(),
            "paid_at": None,
            "policy_synced": False,
            "created_at": _iso(now),
        }


class FakeNotify:
    def __init__(self) -> None:
        self.mode = "ok"
        self.requests: list[httpx.Request] = []

    @property
    def events(self) -> list[dict[str, Any]]:
        return [json.loads(r.content) for r in self.requests if r.url.path == "/internal/events"]

    def of_type(self, event_type: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["event_type"] == event_type]

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if (resp := _failure(self.mode, request)) is not None:
            return resp
        body = json.loads(request.content)
        has_note = body.get("recipient_user_id") is not None and body.get("notification") is not None
        return _json(
            201, {"audit_event_id": str(uuid.uuid4()), "notification_id": str(uuid.uuid4()) if has_note else None}
        )


class FakePeers:
    def __init__(self) -> None:
        self.underwriting = FakeUnderwriting()
        self.billing = FakeBilling()
        self.notify = FakeNotify()
        self.transport = httpx.MockTransport(self.handle)

    def handle(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        if host == "underwriting.test":
            return self.underwriting.handle(request)
        if host == "billing.test":
            return self.billing.handle(request)
        if host == "notify.test":
            return self.notify.handle(request)
        raise httpx.ConnectError(f"unknown host {host}", request=request)

    @property
    def all_requests(self) -> list[httpx.Request]:
        return self.underwriting.requests + self.billing.requests + self.notify.requests
