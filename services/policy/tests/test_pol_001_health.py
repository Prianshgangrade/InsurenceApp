"""POL-001: GET /health - 200 Health{service:'policy', checks:{postgres}}, 503 DOWN when Postgres is down."""

import re

from fastapi.testclient import TestClient

from app.clients.peers import Peers
from app.main import create_app
from tests.conftest import FakeClock, make_settings
from tests.fakes import FakePeers, InMemoryRepository

ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
HEALTH_KEYS = {"service", "status", "version", "time", "checks"}


def test_POL_001_health_up_returns_200_with_exact_contract_shape(client):
    response = client.get("/health")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == HEALTH_KEYS
    assert body["service"] == "policy"
    assert body["status"] == "UP"
    assert body["version"] == "1.0.0"
    assert body["checks"] == {"postgres": "UP"}
    assert ISO_MS.match(body["time"])


def test_POL_001_health_needs_no_credentials_and_echoes_request_id(client):
    response = client.get("/health", headers={"X-Request-Id": "probe-1"})

    assert response.status_code == 200
    assert response.headers["x-request-id"] == "probe-1"


def test_POL_001_health_returns_503_down_when_postgres_unreachable(client, monkeypatch):
    monkeypatch.setattr(client.app.state.repo, "ping", lambda: False)

    response = client.get("/health")

    assert response.status_code == 503
    body = response.json()
    assert set(body) == HEALTH_KEYS  # same shape, not wrapped in the ApiError envelope
    assert body["status"] == "DOWN"
    assert body["checks"] == {"postgres": "DOWN"}
    assert "error" not in body


def test_POL_001_health_treats_a_raising_ping_as_down(client, monkeypatch):
    def boom() -> bool:
        raise RuntimeError("connection reset")

    monkeypatch.setattr(client.app.state.repo, "ping", boom)

    response = client.get("/health")

    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "DOWN"}


def test_POL_001_only_get_health_is_exempt_from_the_internal_key(client):
    assert client.post("/health").status_code == 401


def test_POL_001_health_is_down_fast_against_an_unreachable_real_database():
    """The real PostgresRepository against a closed port: 503 DOWN quickly, app still boots (bootstrap deferred)."""
    import time

    settings = make_settings("postgresql+psycopg://policy_svc:x@127.0.0.1:1/policy_db")
    peers = FakePeers()
    app = create_app(settings, None, Peers.from_settings(settings, transport=peers.transport), FakeClock())
    with TestClient(app) as client:
        started = time.perf_counter()
        response = client.get("/health")
        elapsed = time.perf_counter() - started

    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "DOWN"}
    assert elapsed < 5


def test_POL_001_bootstrap_is_retried_by_health_when_db_was_down_at_startup():
    class FlakyRepo(InMemoryRepository):
        def __init__(self) -> None:
            super().__init__()
            self.fail = True

        def bootstrap(self) -> bool:
            if self.fail:
                raise ConnectionError("db down")
            return super().bootstrap()

    repo = FlakyRepo()
    settings = make_settings()
    app = create_app(settings, repo, Peers.from_settings(settings, transport=FakePeers().transport), FakeClock())
    with TestClient(app) as client:
        assert app.state.bootstrapped is False
        repo.fail = False
        assert client.get("/health").status_code == 200
        assert app.state.bootstrapped is True
        assert repo.bootstrap_calls == 1
