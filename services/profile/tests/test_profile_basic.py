"""PRF-001 (health + required key) and PRF-002 (internal-key / identity guard)."""

import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.__main__ import main
from tests.conftest import ALICE, INTERNAL, KEY, Env, make_settings


def test_PRF_001_health_up_down_and_the_key_is_required(env: Env, tmp_path: Path, monkeypatch, capsys):
    response = env.client.get("/health")  # no key needed
    body = response.json()
    assert response.status_code == 200
    assert (body["service"], body["status"], body["version"]) == ("profile", "UP", "1.0.0")
    assert body["checks"] == {"store": "UP"}
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", body["time"])

    from fastapi.testclient import TestClient

    from app.main import create_app

    broken = make_settings(str(tmp_path / "missing" / "profile.sqlite3"))
    with TestClient(create_app(broken)) as client:
        down = client.get("/health")
    assert down.status_code == 503
    assert down.json()["status"] == "DOWN" and down.json()["checks"] == {"store": "DOWN"}

    # the service refuses to start without a valid PII_ENCRYPTION_KEY, and never echoes what was given
    with pytest.raises(ValidationError) as missing:
        make_settings("x.sqlite3", pii_encryption_key=None)
    assert "pii_encryption_key" in str(missing.value)
    with pytest.raises(ValidationError) as invalid:
        make_settings("x.sqlite3", pii_encryption_key="not-a-key-TOPSECRETVALUE")
    assert "PII_ENCRYPTION_KEY" in str(invalid.value) and "TOPSECRETVALUE" not in str(invalid.value)

    monkeypatch.chdir(tmp_path)  # no .env here
    monkeypatch.setenv("INTERNAL_API_KEY", "k")
    monkeypatch.setenv("PII_ENCRYPTION_KEY", "bad-key-TOPSECRETVALUE")
    with pytest.raises(SystemExit) as exited:
        main()
    printed = capsys.readouterr().err
    assert exited.value.code == 1 and "PII_ENCRYPTION_KEY" in printed and "TOPSECRETVALUE" not in printed
    assert KEY not in printed


def test_PRF_002_internal_key_identity_guard_and_uniform_errors(env: Env):
    c = env.client
    no_key = c.get("/profile", headers={"X-User-Id": "x", "X-User-Role": "CLIENT"})
    assert no_key.status_code == 401 and no_key.json()["error"]["code"] == "UNAUTHENTICATED"
    assert c.get("/profile", headers={"X-Internal-Key": "wrong"}).status_code == 401
    assert c.get("/nowhere", headers={"X-Internal-Key": "wrong"}).status_code == 401  # existence not leaked
    assert c.get("/profile", headers=INTERNAL).json()["error"]["code"] == "UNAUTHENTICATED"  # no identity
    bad_role = {**INTERNAL, "X-User-Id": ALICE["X-User-Id"], "X-User-Role": "SUPERUSER"}
    assert c.get("/profile", headers=bad_role).status_code == 401
    assert c.get("/nowhere", headers=ALICE).json() == {"error": {"code": "NOT_FOUND", "message": "Route not found"}}
    assert c.get("/health", headers={"X-Request-Id": "req-123"}).headers["X-Request-Id"] == "req-123"
    assert c.get("/profile", headers=ALICE).headers["X-Request-Id"]  # generated when absent
    malformed = c.put("/profile", content="{bad", headers={**ALICE, "Content-Type": "application/json"})
    assert malformed.status_code == 400 and malformed.json()["error"]["code"] == "BAD_REQUEST"
    wrong_type = c.put("/profile", content="x=1", headers={**ALICE, "Content-Type": "text/plain"})
    assert wrong_type.status_code == 400
