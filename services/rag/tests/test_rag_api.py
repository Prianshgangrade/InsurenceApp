"""RAG-001..RAG-003: health, security guard, document endpoints (one focused test per feature)."""

import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from tests.conftest import ADMIN, ALICE, INTERNAL, INTERNAL_KEY, Env, doc_body, ingest


def test_RAG_001_health_up_and_down(env: Env, tmp_path: Path):
    body = env.client.get("/health").json()  # no key needed
    assert env.client.get("/health").status_code == 200
    assert body["service"] == "rag" and body["status"] == "UP" and body["version"] == "1.0.0"
    assert body["checks"] == {"store": "UP"}
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", body["time"])

    broken = Settings(internal_api_key=INTERNAL_KEY, rag_database_path=str(tmp_path / "missing" / "rag.sqlite3"))
    with TestClient(create_app(broken)) as client:
        response = client.get("/health")
    assert response.status_code == 503
    assert response.json()["status"] == "DOWN" and response.json()["checks"] == {"store": "DOWN"}


def test_RAG_002_internal_key_and_identity_guard(env: Env):
    c = env.client
    no_key = c.post("/rag/query", json={"question": "anything"}, headers={"X-User-Id": "x", "X-User-Role": "CLIENT"})
    assert no_key.status_code == 401 and no_key.json()["error"]["code"] == "UNAUTHENTICATED"
    wrong = c.get("/rag/documents", headers={"X-Internal-Key": "nope"})
    assert wrong.status_code == 401
    assert c.get("/nowhere", headers={"X-Internal-Key": "nope"}).status_code == 401  # existence not leaked
    no_user = c.post("/rag/query", json={"question": "anything"}, headers=INTERNAL)
    assert no_user.status_code == 401 and no_user.json()["error"]["code"] == "UNAUTHENTICATED"
    assert c.get("/nowhere", headers=ALICE).json() == {"error": {"code": "NOT_FOUND", "message": "Route not found"}}
    echoed = c.get("/health", headers={"X-Request-Id": "req-123"})
    assert echoed.headers["X-Request-Id"] == "req-123"
    assert (
        c.post("/rag/query", content="{bad", headers={**ALICE, "Content-Type": "application/json"}).status_code == 400
    )


def test_RAG_003_document_endpoints_and_validation(env: Env):
    c = env.client
    created = ingest(env, title="Auto wording", policy_plan_id="AUTO")
    assert set(created) == {
        "id", "doc_id", "doc_type", "title", "policy_plan_id", "version", "effective_date",
        "visibility_role", "owner_user_id", "blob_name", "chunk_count", "created_at",
    }  # fmt: skip
    assert created["chunk_count"] >= 1 and created["version"] == 1 and created["id"] != created["doc_id"]

    listing = c.get("/rag/documents", headers=ADMIN).json()
    assert listing["total"] == 1 and listing["page"] == 1 and listing["page_size"] == 20
    assert listing["items"][0]["id"] == created["id"]
    assert c.get("/rag/documents?policy_plan_id=HOME", headers=ADMIN).json()["total"] == 0

    assert c.get("/rag/documents", headers=ALICE).status_code == 403  # CLIENT is not allowed
    assert c.post("/rag/documents", json=doc_body(), headers=ALICE).json()["error"]["code"] == "FORBIDDEN"

    def issue(**overrides) -> dict:
        response = c.post("/rag/documents", json=doc_body(**overrides), headers=ADMIN)
        assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR"
        return response.json()["error"]["details"][0]

    assert issue(extra="x")["issue"] == "unknown field"
    assert issue(visibility_role="OWNER")["field"] == "owner_user_id"  # OWNER needs an owner
    assert (
        issue(owner_user_id="00000000-0000-4000-8000-0000000000a1")["field"] == "owner_user_id"
    )  # ...only OWNER has one
    assert issue(effective_date="2026-13-01")["field"] == "effective_date"
    assert issue(content="too short")["field"] == "content"
    assert issue(version=0)["field"] == "version"
    assert c.get("/rag/documents?page_size=0", headers=ADMIN).status_code == 422
