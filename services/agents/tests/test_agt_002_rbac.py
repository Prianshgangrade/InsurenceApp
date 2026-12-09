"""AGT-002: RBAC (04 §5) and validation (02 §11): the agent, updates and preferences are CLIENT-only and own-only;
the outbox is ADMIN-only; unknown fields / bad lengths -> 422; another user's conversation -> 404."""

from tests.conftest import ADMIN, ALICE, BOB, Env


def test_AGT_002_roles(env: Env):
    c = env.client
    for method, path in [
        ("POST", "/agents/assistant/messages"),
        ("GET", "/agents/assistant/conversations"),
        ("GET", "/agents/updates"),
        ("POST", "/agents/updates/read-all"),
        ("GET", "/agents/preferences"),
    ]:
        body = {"message": "hello"} if method == "POST" and "messages" in path else None
        response = c.request(method, path, headers=ADMIN, json=body)
        assert response.status_code == 403 and response.json()["error"]["code"] == "FORBIDDEN", path
    assert c.get("/agents/outbox", headers=ALICE).status_code == 403
    assert c.get("/agents/outbox", headers=ADMIN).status_code == 200


def test_AGT_002_validation(env: Env):
    c = env.client
    for body in ({}, {"message": ""}, {"message": "x" * 1001}, {"message": "hi", "extra": 1},
                 {"message": "hi", "conversation_id": "not-a-uuid"}):  # fmt: skip
        response = c.post("/agents/assistant/messages", json=body, headers=ALICE)
        assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR", body
        assert response.json()["error"]["details"]
    assert c.put("/agents/preferences", json={"email_updates": "maybe"}, headers=ALICE).status_code == 422
    assert c.put("/agents/preferences", json={"email_updates": True, "x": 1}, headers=ALICE).status_code == 422
    assert c.get("/agents/updates?page_size=101", headers=ALICE).status_code == 422


def test_AGT_002_conversations_are_own_only(env: Env):
    first = env.ask("show my claims")
    assert first.status_code == 200
    cid = first.json()["conversation_id"]
    assert env.client.get(f"/agents/assistant/conversations/{cid}", headers=BOB).status_code == 404
    assert env.ask("and my invoices?", headers=BOB, conversation_id=cid).status_code == 404
    assert env.client.get("/agents/assistant/conversations", headers=BOB).json()["total"] == 0
    missing = "00000000-0000-4000-8000-00000000dead"
    assert env.client.get(f"/agents/assistant/conversations/{missing}", headers=ALICE).status_code == 404
