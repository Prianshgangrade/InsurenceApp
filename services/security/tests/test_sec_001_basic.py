"""SEC-001: GET /health, the internal-key guard on every other route, the identity guard and the uniform error shape."""

import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import create_app
from tests.conftest import ADMIN, ALICE, ALICE_ID, INTERNAL, Env, make_settings


def test_SEC_001_health_up_and_down(env: Env, tmp_path: Path):
    response = env.client.get("/health", headers={"X-Request-Id": "req-health-1"})  # no key needed
    body = response.json()
    assert response.status_code == 200
    assert response.headers["X-Request-Id"] == "req-health-1"
    assert (body["service"], body["status"], body["version"]) == ("security", "UP", "1.0.0")
    assert body["checks"] == {"store": "UP"}
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", body["time"])
    assert env.client.get("/health").headers["X-Request-Id"]  # generated when absent

    broken = make_settings(str(tmp_path / "missing" / "security.sqlite3"))
    with TestClient(create_app(broken)) as client:
        down = client.get("/health")
    assert down.status_code == 503
    assert down.json()["status"] == "DOWN" and down.json()["checks"] == {"store": "DOWN"}


def test_SEC_001_every_other_route_needs_the_internal_key(env: Env):
    routes = [
        ("POST", "/internal/incidents"),
        ("GET", f"/internal/users/{ALICE_ID}/standing"),
        ("GET", "/security/incidents"),
        ("GET", "/security/users"),
        ("GET", f"/security/users/{ALICE_ID}"),
        ("POST", f"/security/users/{ALICE_ID}/ban"),
        ("GET", "/no/such/route"),  # an unknown path does not leak that it is unknown
    ]
    for method, path in routes:
        for headers in ({}, {"X-Internal-Key": "wrong"}, {"X-User-Id": ALICE_ID, "X-User-Role": "ADMIN"}):
            response = env.client.request(method, path, headers=headers)
            assert response.status_code == 401, (method, path, headers)
            assert response.json() == {
                "error": {"code": "UNAUTHENTICATED", "message": "Missing or invalid X-Internal-Key"}
            }


def test_SEC_001_identity_guard_and_uniform_errors(env: Env):
    c = env.client
    # /security/* needs the gateway's identity headers; /internal/* ignores them
    assert c.get("/security/incidents", headers=INTERNAL).status_code == 401
    bad = {**INTERNAL, "X-User-Id": "not-a-uuid", "X-User-Role": "ADMIN"}
    assert c.get("/security/incidents", headers=bad).status_code == 401
    assert (
        c.get("/security/incidents", headers={**INTERNAL, "X-User-Id": ALICE_ID, "X-User-Role": "ROOT"}).status_code
        == 401
    )
    assert c.get("/security/incidents", headers=ALICE).status_code == 403
    assert c.get("/security/incidents", headers=ADMIN).status_code == 200
    assert c.get(f"/internal/users/{ALICE_ID}/standing", headers=INTERNAL).status_code == 200

    not_found = c.get("/no/such/route", headers=INTERNAL)
    assert not_found.status_code == 404
    assert not_found.json() == {"error": {"code": "NOT_FOUND", "message": "Route not found"}}
    assert c.delete("/security/incidents", headers=ADMIN).json()["error"]["code"] == "NOT_FOUND"  # no such method

    malformed = c.post(
        "/internal/incidents", content="{not json", headers={**INTERNAL, "Content-Type": "application/json"}
    )
    assert malformed.status_code == 400 and malformed.json()["error"]["code"] == "BAD_REQUEST"
    text = c.post("/internal/incidents", content="hello", headers={**INTERNAL, "Content-Type": "text/plain"})
    assert text.status_code == 400 and text.json()["error"]["code"] == "BAD_REQUEST"
    invalid = c.post("/internal/incidents", json={}, headers=INTERNAL)
    error = invalid.json()["error"]
    assert invalid.status_code == 422 and error["code"] == "VALIDATION_ERROR"
    assert {"field": "user_id", "issue": "required"} in error["details"]
    assert set(c.get("/security/incidents?page=0", headers=ADMIN).json()) == {
        "error"
    }  # details only on VALIDATION_ERROR
