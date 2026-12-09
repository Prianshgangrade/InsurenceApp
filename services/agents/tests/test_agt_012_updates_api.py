"""AGT-012: the updates API (02 §11): own updates newest first with unread_count, unread filter, mark one read
(idempotent; another user's -> 404), read-all, and preferences (default email_updates true)."""

from tests.conftest import ALICE, ALICE_ID, BOB, CLM_A, POL_A, Env, feed_item


def test_AGT_012_updates_read_flow(env: Env):
    env.tick()
    env.world.feed = [feed_item(1, ALICE_ID, "POLICY_ACTIVATED", "POLICY", POL_A)]
    env.tick()
    env.clock.tick()
    env.world.feed.append(feed_item(2, ALICE_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_A))
    env.tick()
    c = env.client
    page = c.get("/agents/updates", headers=ALICE).json()
    assert page["total"] == 2 and page["unread_count"] == 2 and page["page"] == 1 and page["page_size"] == 20
    newest, older = page["items"]
    assert newest["kind"] == "CLAIM_SUBMITTED" and older["kind"] == "POLICY_ACTIVATED"
    assert set(newest) == {
        "id",
        "user_id",
        "kind",
        "entity_type",
        "entity_id",
        "number",
        "title",
        "message",
        "next_step",
        "summary",
        "summary_writer",
        "read",
        "read_at",
        "email",
        "created_at",
    }

    assert c.post(f"/agents/updates/{newest['id']}/read", headers=BOB).status_code == 404
    read = c.post(f"/agents/updates/{newest['id']}/read", headers=ALICE).json()
    assert read["read"] is True and read["read_at"]
    assert c.post(f"/agents/updates/{newest['id']}/read", headers=ALICE).json()["read_at"] == read["read_at"]
    unread = c.get("/agents/updates?unread=true", headers=ALICE).json()
    assert [u["id"] for u in unread["items"]] == [older["id"]] and unread["unread_count"] == 1
    assert c.post("/agents/updates/read-all", headers=ALICE).json() == {"updated": 1}
    assert c.get("/agents/updates", headers=ALICE).json()["unread_count"] == 0
    assert c.get("/agents/updates", headers=BOB).json()["total"] == 0


def test_AGT_012_preferences(env: Env):
    c = env.client
    assert c.get("/agents/preferences", headers=ALICE).json() == {"email_updates": True, "updated_at": None}
    saved = c.put("/agents/preferences", json={"email_updates": False}, headers=ALICE).json()
    assert saved["email_updates"] is False and saved["updated_at"] == "2026-12-12T10:00:00.000Z"
    assert c.get("/agents/preferences", headers=ALICE).json() == saved
    assert c.get("/agents/preferences", headers=BOB).json()["email_updates"] is True
