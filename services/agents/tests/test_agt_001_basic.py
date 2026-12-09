"""AGT-001: GET /health, the internal-key guard on every other route, the identity guard and the uniform error shape."""

import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import create_app
from tests.conftest import ADMIN, ALICE, ALICE_ID, INTERNAL, Env, make_settings


def test_AGT_001_health_up_and_down(env: Env, tmp_path: Path):
    response = env.client.get("/health", headers={"X-Request-Id": "req-1"})
    body = response.json()
    assert response.status_code == 200 and response.headers["X-Request-Id"] == "req-1"
    assert (body["service"], body["status"], body["version"], body["checks"]) == ("agents", "UP", "1.0.0",
                                                                                   {"store": "UP"})  # fmt: skip
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", body["time"])
    broken = make_settings(str(tmp_path / "missing" / "a.sqlite3"), str(tmp_path / "o"), False)
    with TestClient(create_app(broken)) as client:
        down = client.get("/health")
    assert down.status_code == 503 and down.json()["checks"] == {"store": "DOWN"}


def test_AGT_001_every_other_route_needs_the_internal_key(env: Env):
    routes = [
        ("POST", "/agents/assistant/messages"),
        ("GET", "/agents/assistant/conversations"),
        ("GET", "/agents/updates"),
        ("PUT", "/agents/preferences"),
        ("GET", "/agents/outbox"),
        ("GET", "/no/such/route"),
    ]
    for method, path in routes:
        for headers in ({}, {"X-Internal-Key": "wrong"}, {"X-User-Id": ALICE_ID, "X-User-Role": "CLIENT"}):
            response = env.client.request(method, path, headers=headers)
            assert response.status_code == 401, (method, path)
            expected = {"code": "UNAUTHENTICATED", "message": "Missing or invalid X-Internal-Key"}
            assert response.json() == {"error": expected}


def test_AGT_001_identity_guard_and_uniform_errors(env: Env):
    c = env.client
    assert c.get("/agents/updates", headers=INTERNAL).status_code == 401
    bad = {**INTERNAL, "X-User-Id": "nope", "X-User-Role": "CLIENT"}
    assert c.get("/agents/updates", headers=bad).json()["error"]["code"] == "UNAUTHENTICATED"
    nf = c.get("/no/such/route", headers=ALICE)
    assert nf.status_code == 404 and nf.json() == {"error": {"code": "NOT_FOUND", "message": "Route not found"}}
    json_type = {**ALICE, "Content-Type": "application/json"}
    malformed = c.post("/agents/assistant/messages", content="{x", headers=json_type)
    assert malformed.status_code == 400 and malformed.json()["error"]["code"] == "BAD_REQUEST"
    text = c.post("/agents/assistant/messages", content="hi", headers={**ALICE, "Content-Type": "text/plain"})
    assert text.status_code == 400
    assert set(c.get("/agents/outbox?page=0", headers=ADMIN).json()["error"]) == {"code", "message", "details"}
