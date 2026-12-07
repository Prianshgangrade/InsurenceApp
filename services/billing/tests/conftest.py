"""Shared fixtures. Every API test runs against each storage backend:

memory - tests/fakes.py InMemoryRepository (fast, no dependencies; the default run needs NO env vars)
live   - the real SqlRepository on a real PostgreSQL; only when BILLING_TEST_DATABASE_URL is set. The schema is
         bootstrapped from migrations/001_init.sql and all four tables are TRUNCATEd before each test.

Peers (Policy, Claims, Notify) are always the in-process fakes from tests/fakes.py, reached through the real
httpx clients via MockTransport.
"""

import os
import threading
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.repo.base import LedgerFilter, Repository, Row
from tests.fakes import CLAIMS_URL, NOTIFY_URL, POLICY_URL, FakePeers, InMemoryRepository

INTERNAL_KEY = "test-internal-key"
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
CAROL_ID = "00000000-0000-4000-8000-0000000000a3"
LIVE_URL = os.environ.get("BILLING_TEST_DATABASE_URL")
BACKENDS = ["memory", *(["live"] if LIVE_URL else [])]

INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")
BOB = as_user(BOB_ID, "CLIENT")
CAROL = as_user(CAROL_ID, "CLIENT")
GOOD_CARD = {"payment_method": {"type": "CARD", "token": "tok_visa"}}
DECLINED_CARD = {"payment_method": {"type": "CARD", "token": "tok_declined"}}


class SteppingClock:
    """Deterministic, thread-safe clock: every call returns a time `step` later (default 1 s), starting at .123 s
    so the millisecond formatting is exercised."""

    def __init__(self, start: datetime | None = None, step: timedelta = timedelta(seconds=1)):
        self.now = start or datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)
        self.step = step
        self._lock = threading.Lock()

    def __call__(self) -> datetime:
        with self._lock:
            current, self.now = self.now, self.now + self.step
            return current


def make_settings(url: str = "postgresql+psycopg://unused:unused@unused.invalid:5433/billing_db") -> Settings:
    return Settings(
        _env_file=None,
        internal_api_key=INTERNAL_KEY,
        billing_database_url=url,
        port=8004,
        log_level="info",
        policy_service_url=POLICY_URL,
        claims_service_url=CLAIMS_URL,
        notify_service_url=NOTIFY_URL,
    )


def live_repo() -> Repository:
    """Fresh SqlRepository on the live database: schema bootstrapped, all billing tables emptied."""
    from sqlalchemy import text

    from app.repo.sql import SqlRepository

    assert LIVE_URL
    repo = SqlRepository.from_url(LIVE_URL)
    repo.bootstrap()
    with repo.engine.begin() as conn:  # TRUNCATE does not fire the row-level immutability trigger
        conn.execute(text("TRUNCATE ledger_entries, payments, payouts, invoices RESTART IDENTITY"))
    return repo


@dataclass
class Env:
    client: TestClient
    peers: FakePeers
    repo: Repository
    clock: SteppingClock
    backend: str

    # ---- seeding through the real internal endpoints (what Policy B / Claims E would do) -----------------
    def seed_invoice(self, owner: str = ALICE_ID, amount: int = 6_000, policy_id: str | None = None) -> dict:
        policy_id = policy_id or str(uuid.uuid4())
        r = self.client.post(
            "/internal/invoices",
            json={"policy_id": policy_id, "owner_user_id": owner, "amount_inr": amount},
            headers=INTERNAL,
        )
        assert r.status_code == 201, r.text
        inv = r.json()
        self.peers.policy.register(policy_id, owner, inv["id"], amount)
        return inv

    def seed_payout(self, owner: str = ALICE_ID, amount: int = 140_000, claim_id: str | None = None) -> dict:
        claim_id = claim_id or str(uuid.uuid4())
        policy_id = str(uuid.uuid4())
        r = self.client.post(
            "/internal/payouts",
            json={"claim_id": claim_id, "policy_id": policy_id, "owner_user_id": owner, "amount_inr": amount},
            headers=INTERNAL,
        )
        assert r.status_code == 201, r.text
        payout = r.json()
        self.peers.claims.register(claim_id, policy_id, owner, payout["id"], amount)
        return payout

    def pay(self, invoice_id: str, headers: dict[str, str] = ALICE, body: dict | None = None):
        return self.client.post(f"/billing/invoices/{invoice_id}/pay", json=body or GOOD_CARD, headers=headers)

    def disburse(self, payout_id: str, headers: dict[str, str] = ADMIN):
        return self.client.post(f"/billing/payouts/{payout_id}/disburse", headers=headers)

    # ---- direct store reads (assert what was committed) -----------------------------------------------------
    def payments(self, invoice_id: str) -> list[Row]:
        with self.repo.transaction() as tx:
            return tx.list_payments(invoice_id)

    def ledger(self, ref_id: str | None = None) -> list[Row]:
        with self.repo.transaction() as tx:
            rows, _ = tx.list_ledger(LedgerFilter(ref_id=ref_id), 1, 10_000)
            return rows

    def invoice_row(self, invoice_id: str) -> Row | None:
        with self.repo.transaction() as tx:
            return tx.get_invoice(invoice_id)

    def payout_row(self, payout_id: str) -> Row | None:
        with self.repo.transaction() as tx:
            return tx.get_payout(payout_id)


@pytest.fixture
def clock() -> SteppingClock:
    return SteppingClock()


@pytest.fixture(params=BACKENDS)
def env(request: pytest.FixtureRequest, clock: SteppingClock) -> Iterator[Env]:
    backend = request.param
    peers = FakePeers()
    if backend == "memory":
        repo: Repository = InMemoryRepository()
        settings = make_settings()
    else:
        repo = live_repo()
        settings = make_settings(LIVE_URL or "")
    app = create_app(settings, repo, clock, transport=peers.transport)
    with TestClient(app) as test_client:  # `with` runs the lifespan (schema bootstrap)
        yield Env(client=test_client, peers=peers, repo=repo, clock=clock, backend=backend)


@pytest.fixture
def client(env: Env) -> TestClient:
    return env.client


def assert_error(response: Any, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert list(body) == ["error"], f"non-uniform error body: {body}"
    assert body["error"]["code"] == code, body
    assert isinstance(body["error"]["message"], str) and body["error"]["message"]
    if code != "VALIDATION_ERROR":
        assert "details" not in body["error"]
    return body["error"]
