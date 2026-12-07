"""Shared fixtures. Every API test runs against each storage backend:

memory  - tests/fakes.py InMemoryRepository (fast, no dependencies; default)
live    - the real PostgresRepository on a real PostgreSQL; only when POLICY_TEST_DATABASE_URL is set. Tables in that
          database are truncated before every test.

Peers (Underwriting, Billing, Notify) are always in-process fakes behind httpx.MockTransport (tests/fakes.py), driven
through the REAL HTTP clients in app/clients.
"""

import os
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.clients.peers import Peers
from app.config import Settings
from app.main import create_app
from tests.fakes import BILLING_URL, NOTIFY_URL, UW_URL, FakePeers, InMemoryRepository

INTERNAL_KEY = "test-internal-key"
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
CAROL_ID = "00000000-0000-4000-8000-0000000000a3"
LIVE_URL = os.environ.get("POLICY_TEST_DATABASE_URL")
BACKENDS = ["memory", *(["live"] if LIVE_URL else [])]

INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")
BOB = as_user(BOB_ID, "CLIENT")
CAROL = as_user(CAROL_ID, "CLIENT")

# 04 §1.5 test vectors
AUTO_Q: dict[str, Any] = {  # score 33 LOW, premium 6_000
    "product_type": "AUTO",
    "applicant_age": 30,
    "prior_claims_count": 0,
    "coverage_amount_inr": 500_000,
    "deductible_inr": 10_000,
    "risk_attributes": {"vehicle_age_years": 5, "annual_mileage": 12_000},
}
HEALTH_Q: dict[str, Any] = {  # score 56 MEDIUM, premium 20_250
    "product_type": "HEALTH",
    "applicant_age": 40,
    "prior_claims_count": 1,
    "coverage_amount_inr": 1_000_000,
    "deductible_inr": 50_000,
    "risk_attributes": {"smoker": True, "bmi": 31.0},
}
HOME_Q: dict[str, Any] = {  # score 57 MEDIUM, premium 13_125
    "product_type": "HOME",
    "applicant_age": 45,
    "prior_claims_count": 2,
    "coverage_amount_inr": 3_000_000,
    "deductible_inr": 30_000,
    "risk_attributes": {"property_age_years": 40, "flood_zone": True},
}
DECLINE_Q: dict[str, Any] = {  # score 100 VERY_HIGH, DECLINED
    "product_type": "HEALTH",
    "applicant_age": 66,
    "prior_claims_count": 5,
    "coverage_amount_inr": 1_000_000,
    "deductible_inr": 20_000,
    "risk_attributes": {"smoker": True, "bmi": 36.0},
}

T0 = datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)


class FakeClock:
    """Deterministic clock: each call returns a time 1 ms later (so created_at values are distinct and ordered).
    `advance()` jumps forward, e.g. past a quote's 24 h validity or a policy's end_date."""

    def __init__(self, start: datetime = T0, step: timedelta = timedelta(milliseconds=1)):
        self.now = start
        self.step = step

    def __call__(self) -> datetime:
        current, self.now = self.now, self.now + self.step
        return current

    def advance(self, delta: timedelta) -> None:
        self.now += delta


def make_settings(url: str = "postgresql+psycopg://unused:unused@unused.invalid:1/policy_db") -> Settings:
    return Settings(
        _env_file=None,
        internal_api_key=INTERNAL_KEY,
        policy_database_url=url,
        port=8001,
        log_level="info",
        underwriting_service_url=UW_URL,
        billing_service_url=BILLING_URL,
        notify_service_url=NOTIFY_URL,
    )


def reset_live_db() -> None:
    from app.repo.postgres import PostgresRepository

    repo = PostgresRepository.from_url(LIVE_URL)  # type: ignore[arg-type]
    try:
        repo.bootstrap()
        with repo.engine.begin() as conn:
            conn.exec_driver_sql("TRUNCATE policies, quotes, plans")
    finally:
        repo.close()


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def peers() -> FakePeers:
    return FakePeers()


@pytest.fixture(params=BACKENDS)
def client(request: pytest.FixtureRequest, clock: FakeClock, peers: FakePeers) -> Iterator[TestClient]:
    backend = request.param
    if backend == "memory":
        settings = make_settings()
        repo: Any = InMemoryRepository()
    else:
        reset_live_db()
        settings = make_settings(LIVE_URL)  # type: ignore[arg-type]
        repo = None  # the app builds its own PostgresRepository (+ bootstrap) from the settings
    app = create_app(settings, repo, Peers.from_settings(settings, transport=peers.transport), clock)
    with TestClient(app) as test_client:  # `with` runs the lifespan (schema bootstrap)
        test_client.backend = backend  # type: ignore[attr-defined]
        test_client.peers = peers  # type: ignore[attr-defined]
        test_client.clock = clock  # type: ignore[attr-defined]
        yield test_client


# ------------------------------------------------------------------------------------------------ helpers
def assert_error(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert list(body) == ["error"], f"non-uniform error body: {body}"
    assert body["error"]["code"] == code, body
    assert isinstance(body["error"]["message"], str) and body["error"]["message"]
    if code != "VALIDATION_ERROR":
        assert "details" not in body["error"]
    return body["error"]


def make_quote(client: TestClient, headers: dict[str, str] = ALICE, payload: dict[str, Any] = AUTO_Q) -> dict:
    response = client.post("/quotes", json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def make_policy(client: TestClient, headers: dict[str, str] = ALICE, payload: dict[str, Any] = AUTO_Q) -> dict:
    quote = make_quote(client, headers, payload)
    response = client.post("/policies", json={"quote_id": quote["id"]}, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def activate(client: TestClient, policy: dict, paid_at: str = "2026-12-01T10:30:00.000Z", **overrides: Any):
    body = {"invoice_id": policy["invoice_id"], "paid_at": paid_at, **overrides}
    return client.post(f"/internal/policies/{policy['id']}/activate", json=body, headers=INTERNAL)


def make_active_policy(
    client: TestClient, headers: dict[str, str] = ALICE, payload: dict[str, Any] = AUTO_Q, paid_at: str | None = None
) -> dict:
    policy = make_policy(client, headers, payload)
    paid = paid_at or "2026-12-01T10:30:00.000Z"
    client.peers.billing.mark_paid(policy["id"], paid_at=paid)  # type: ignore[attr-defined]
    response = activate(client, policy, paid)
    assert response.status_code == 200, response.text
    return response.json()
