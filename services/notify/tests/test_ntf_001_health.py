"""NTF-001: GET /health - 200 Health{service:'notify', checks:{mongo}} when Mongo answers, 503 DOWN otherwise."""

import re

ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
HEALTH_KEYS = {"service", "status", "version", "time", "checks"}


def test_NTF_001_health_up_returns_200_with_exact_contract_shape(client):
    response = client.get("/health")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == HEALTH_KEYS
    assert body["service"] == "notify"
    assert body["status"] == "UP"
    assert body["version"] == "1.0.0"
    assert body["checks"] == {"mongo": "UP"}
    assert ISO_MS.match(body["time"])


def test_NTF_001_health_needs_no_credentials_and_echoes_request_id(client):
    response = client.get("/health", headers={"X-Request-Id": "probe-1"})

    assert response.status_code == 200
    assert response.headers["x-request-id"] == "probe-1"


def test_NTF_001_health_returns_503_down_when_mongo_unreachable(client, monkeypatch):
    async def down() -> bool:
        return False

    monkeypatch.setattr(client.app.state.repo, "ping", down)

    response = client.get("/health")

    assert response.status_code == 503
    body = response.json()
    assert set(body) == HEALTH_KEYS  # same shape, not wrapped in the ApiError envelope
    assert body["status"] == "DOWN"
    assert body["checks"] == {"mongo": "DOWN"}
    assert "error" not in body


def test_NTF_001_health_treats_a_raising_ping_as_down(client, monkeypatch):
    async def boom() -> bool:
        raise RuntimeError("connection reset")

    monkeypatch.setattr(client.app.state.repo, "ping", boom)

    response = client.get("/health")

    assert response.status_code == 503
    assert response.json()["checks"] == {"mongo": "DOWN"}


def test_NTF_001_only_get_health_is_exempt_from_the_internal_key(client):
    assert client.post("/health").status_code == 401  # guard applies to anything that is not GET /health
