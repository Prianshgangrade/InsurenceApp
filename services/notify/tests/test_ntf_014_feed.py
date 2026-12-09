"""NTF-014: GET /internal/notifications/feed (02 §6, call N): every user's notifications in creation order, cursor
paging, read flags not exposed and not changed, internal key required, bad cursor / limit -> 422."""

from tests.conftest import ALICE, ALICE_ID, BOB_ID, INTERNAL, notify_payload, post_event


def test_NTF_014_feed_pages_all_notifications_oldest_first(client):
    post_event(client)  # an audit event without a notification is not in the feed
    ids = [
        post_event(client, **notify_payload(uid, title=f"T{i}"))["notification_id"]
        for i, uid in enumerate([ALICE_ID, BOB_ID, ALICE_ID])
    ]

    first = client.get("/internal/notifications/feed?limit=2", headers=INTERNAL)
    assert first.status_code == 200
    page = first.json()
    assert [i["id"] for i in page["items"]] == ids[:2]
    assert [i["user_id"] for i in page["items"]] == [ALICE_ID, BOB_ID]
    item = page["items"][0]
    assert set(item) == {"id", "user_id", "event_type", "title", "message", "entity_type", "entity_id", "created_at"}
    assert item["title"] == "T0" and item["event_type"] == "CLAIM_SUBMITTED"

    rest = client.get(f"/internal/notifications/feed?after={page['next_cursor']}", headers=INTERNAL).json()
    assert [i["id"] for i in rest["items"]] == ids[2:]
    done = client.get(f"/internal/notifications/feed?after={rest['next_cursor']}", headers=INTERNAL).json()
    assert done == {"items": [], "next_cursor": None}

    # reading the feed marks nothing read
    assert client.get("/notifications", headers=ALICE).json()["unread_count"] == 2


def test_NTF_014_feed_guard_and_validation(client):
    assert client.get("/internal/notifications/feed").status_code == 401
    for query in ("after=not-a-cursor", "limit=0", "limit=201"):
        bad = client.get(f"/internal/notifications/feed?{query}", headers=INTERNAL)
        assert bad.status_code == 422 and bad.json()["error"]["code"] == "VALIDATION_ERROR", query
