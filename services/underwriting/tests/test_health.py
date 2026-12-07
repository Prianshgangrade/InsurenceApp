"""UWR-001: GET /health - 200 Health{service:'underwriting', checks:{redis}} when Redis answers, 503 DOWN otherwise."""

import asyncio
import re
import time

from fastapi.testclient import TestClient

from app.main import create_app
from app.repo.redis_store import RedisRepository
from tests.conftest import SteppingClock, make_settings

ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
HEALTH_KEYS = {"service", "status", "version", "time", "checks"}


def test_UWR_001_health_up_returns_200_with_exact_contract_shape(client):
    response = client.get("/health")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == HEALTH_KEYS
    assert body["service"] == "underwriting"
    assert body["status"] == "UP"
    assert body["version"] == "1.0.0"
    assert body["checks"] == {"redis": "UP"}
    assert body["time"] == "2026-12-01T10:00:00.123Z"  # from the injected clock, ISO-8601 UTC with ms and Z
    assert ISO_MS.match(body["time"])


def test_UWR_001_health_needs_no_credentials_and_echoes_request_id(client):
    response = client.get("/health", headers={"X-Request-Id": "probe-1"})

    assert response.status_code == 200
    assert response.headers["x-request-id"] == "probe-1"


def test_UWR_001_health_returns_503_down_when_redis_ping_fails(client, monkeypatch):
    async def down() -> bool:
        return False

    monkeypatch.setattr(client.app.state.repo, "ping", down)

    response = client.get("/health")

    assert response.status_code == 503
    body = response.json()
    assert set(body) == HEALTH_KEYS  # same shape, not wrapped in the ApiError envelope
    assert body["service"] == "underwriting"
    assert body["status"] == "DOWN"
    assert body["checks"] == {"redis": "DOWN"}
    assert "error" not in body


def test_UWR_001_health_treats_a_raising_ping_as_down(client, monkeypatch):
    async def boom() -> bool:
        raise ConnectionError("connection reset")

    monkeypatch.setattr(client.app.state.repo, "ping", boom)

    response = client.get("/health")

    assert response.status_code == 503
    assert response.json()["checks"] == {"redis": "DOWN"}


def test_UWR_001_health_answers_down_fast_when_redis_hangs(client, monkeypatch):
    async def hang() -> bool:
        await asyncio.sleep(10)
        return True

    monkeypatch.setattr(client.app.state.repo, "ping", hang)

    started = time.perf_counter()
    response = client.get("/health")

    assert response.status_code == 503
    assert time.perf_counter() - started < 2.0  # inside the gateway's 2 s per-service health budget (01 §4)


def test_UWR_001_health_is_503_with_a_real_client_on_an_unreachable_redis():
    app = create_app(
        make_settings("redis://127.0.0.1:1/0"),
        lambda: RedisRepository.from_url("redis://127.0.0.1:1/0"),
        SteppingClock(),
    )
    with TestClient(app) as client:  # startup must not fail just because Redis is down
        started = time.perf_counter()
        response = client.get("/health")
        elapsed = time.perf_counter() - started

    assert response.status_code == 503
    assert response.json()["status"] == "DOWN"
    assert response.json()["checks"] == {"redis": "DOWN"}
    assert elapsed < 2.0


def test_UWR_001_real_repository_ping_is_true_on_the_test_backend(client):
    assert client.get("/health").json()["checks"]["redis"] == "UP"


def test_UWR_001_only_get_health_is_exempt_from_the_internal_key(client):
    assert client.post("/health").status_code == 401  # guard applies to anything that is not GET /health
