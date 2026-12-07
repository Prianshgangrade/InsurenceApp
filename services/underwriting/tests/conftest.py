"""Shared fixtures. Every API test runs against each storage backend, always through the REAL RedisRepository:

fakeredis  - in-process Redis emulator (default; no services or env vars needed)
live       - a real Redis; only when UNDERWRITING_TEST_REDIS_URL is set, e.g. redis://localhost:6379/15.
             Only `uw:*` keys of that database are wiped before each test. db 0 is refused (it is the dev db).

Pure domain tests (scoring, rules) do not use these fixtures and run once.
"""

import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import fakeredis
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.repo.redis_store import KEY_PREFIX, RedisRepository

INTERNAL_KEY = "test-internal-key"
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
LIVE_URL = os.environ.get("UNDERWRITING_TEST_REDIS_URL")
BACKENDS = ["fakeredis", *(["live"] if LIVE_URL else [])]

INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")


# ---- canonical inputs: the five test vectors of 04 §1.5 -----------------------------------------------------
def quote_input(product: str, age: int, prior: int, cov: int, ded: int, attrs: dict[str, Any]) -> dict[str, Any]:
    return {
        "product_type": product,
        "applicant_age": age,
        "prior_claims_count": prior,
        "coverage_amount_inr": cov,
        "deductible_inr": ded,
        "risk_attributes": attrs,
    }


AUTO_Q = quote_input("AUTO", 30, 0, 500_000, 10_000, {"vehicle_age_years": 5, "annual_mileage": 12000})
HEALTH_Q = quote_input("HEALTH", 40, 1, 1_000_000, 50_000, {"smoker": True, "bmi": 31.0})
HOME_Q = quote_input("HOME", 45, 2, 3_000_000, 30_000, {"property_age_years": 40, "flood_zone": True})
DECLINE_Q = quote_input("HEALTH", 66, 5, 1_000_000, 20_000, {"smoker": True, "bmi": 36.0})
ROUND_Q = quote_input("HOME", 30, 0, 1_001_000, 20_000, {"property_age_years": 5, "flood_zone": False})
# (name, input, score, tier, premium or None)
VECTORS = [
    ("v1_auto_low", AUTO_Q, 33, "LOW", 6_000),
    ("v2_health_medium", HEALTH_Q, 56, "MEDIUM", 20_250),
    ("v3_home_medium", HOME_Q, 57, "MEDIUM", 13_125),
    ("v4_health_declined", DECLINE_Q, 100, "VERY_HIGH", None),
    ("v5_home_round_half_up", ROUND_Q, 25, "LOW", 3_504),
]
PRODUCT_FACTOR_CODES = {
    "AUTO": ["VEHICLE_AGE", "ANNUAL_MILEAGE"],
    "HEALTH": ["SMOKER", "BMI"],
    "HOME": ["PROPERTY_AGE", "FLOOD_ZONE"],
}


def request_body(quote: dict[str, Any] | None = None, **overrides: Any) -> dict[str, Any]:
    body = {**(quote or AUTO_Q), "requested_by_user_id": ALICE_ID}
    body.update(overrides)
    return body


class SteppingClock:
    """Deterministic clock: every call returns a time `step` later (default 1 s), starting at .123 s so the
    millisecond formatting is exercised."""

    def __init__(self, start: datetime | None = None, step: timedelta = timedelta(seconds=1)):
        self.now = start or datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)
        self.step = step

    def __call__(self) -> datetime:
        current, self.now = self.now, self.now + self.step
        return current


def make_settings(url: str = "redis://unused.invalid:6379/0") -> Settings:
    return Settings(
        _env_file=None, internal_api_key=INTERNAL_KEY, underwriting_redis_url=url, port=8003, log_level="info"
    )


def _wipe_uw_keys(sync: Any) -> None:
    keys = list(sync.scan_iter(match=f"{KEY_PREFIX}*", count=1000))
    if keys:
        sync.delete(*keys)


@pytest.fixture
def clock() -> SteppingClock:
    return SteppingClock()


@pytest.fixture(params=BACKENDS)
def backend(request: pytest.FixtureRequest) -> Iterator[tuple[str, Any, Any]]:
    """-> (name, sync client for test-side inspection, repo factory for the app)."""
    if request.param == "fakeredis":
        server = fakeredis.FakeServer()
        sync = fakeredis.FakeRedis(server=server, decode_responses=True)

        def factory() -> RedisRepository:
            return RedisRepository(fakeredis.FakeAsyncRedis(server=server, decode_responses=True))

        yield "fakeredis", sync, factory
        return
    import redis

    assert LIVE_URL is not None
    if urlparse(LIVE_URL).path.strip("/") in ("", "0"):
        pytest.fail("UNDERWRITING_TEST_REDIS_URL must name a dedicated test db (e.g. /15), never db 0")
    sync = redis.Redis.from_url(LIVE_URL, decode_responses=True, protocol=2)
    _wipe_uw_keys(sync)
    yield "live", sync, lambda: RedisRepository.from_url(LIVE_URL)
    _wipe_uw_keys(sync)
    sync.close()


@pytest.fixture
def store(backend: tuple[str, Any, Any]) -> Any:
    """Synchronous Redis handle on the same data the app uses (to inspect keys, TTLs, simulate expiry)."""
    return backend[1]


@pytest.fixture
def client(backend: tuple[str, Any, Any], clock: SteppingClock) -> Iterator[TestClient]:
    name, _sync, factory = backend
    app = create_app(make_settings(LIVE_URL or "redis://unused.invalid:6379/0"), factory, clock)
    with TestClient(app) as test_client:  # `with` runs the lifespan (creates the Redis client in the app's loop)
        test_client.backend = name  # type: ignore[attr-defined]
        yield test_client


def assess(client: TestClient, quote: dict[str, Any] | None = None, **overrides: Any) -> dict[str, Any]:
    response = client.post("/internal/assessments", json=request_body(quote, **overrides), headers=INTERNAL)
    assert response.status_code == 201, response.text
    return response.json()


def assert_error(response: Any, status: int, code: str) -> dict[str, Any]:
    assert response.status_code == status, response.text
    body = response.json()
    assert list(body) == ["error"], f"non-uniform error body: {body}"
    assert body["error"]["code"] == code
    assert isinstance(body["error"]["message"], str) and body["error"]["message"]
    if code != "VALIDATION_ERROR":
        assert "details" not in body["error"]
    return body["error"]


def new_id() -> str:
    return str(uuid.uuid4())
