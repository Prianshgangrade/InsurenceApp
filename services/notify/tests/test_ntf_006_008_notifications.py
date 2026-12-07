"""NTF-006: GET /notifications (own only, unread filter, unread_count, pagination, newest first).
NTF-007: POST /notifications/{id}/read.   NTF-008: POST /notifications/read-all."""

import uuid

import pytest

from tests.conftest import ADMIN, ADMIN_ID, ALICE, ALICE_ID, BOB, BOB_ID, CAROL, INTERNAL, notify_payload


def seed(client, recipient: str, count: int = 1, prefix: str = "n") -> list[str]:
    """Create `count` notifications for `recipient`, oldest first; returns their ids in creation order."""
    ids = []
    for i in range(count):
        payload = notify_payload(recipient, title=f"{prefix}{i}", message=f"{prefix} message {i}")
        ids.append(client.post("/internal/events", json=payload, headers=INTERNAL).json()["notification_id"])
    return ids


def listing(client, headers, **params) -> dict:
    response = client.get("/notifications", headers=headers, params=params)
    assert response.status_code == 200, response.text
    return response.json()


# ---------------------------------------------------------------- NTF-006 -----------------------------------
def test_NTF_006_list_has_exact_page_shape_with_unread_count(client):
    seed(client, ALICE_ID, 2)

    body = listing(client, ALICE)

    assert set(body) == {"items", "page", "page_size", "total", "unread_count"}
    assert (body["page"], body["page_size"], body["total"], body["unread_count"]) == (1, 20, 2, 2)
    assert set(body["items"][0]) == {
        "id",
        "user_id",
        "event_type",
        "title",
        "message",
        "entity_type",
        "entity_id",
        "read",
        "read_at",
        "created_at",
    }


def test_NTF_006_a_user_only_sees_their_own_notifications(client):
    alice_ids = seed(client, ALICE_ID, 2, "a")
    seed(client, BOB_ID, 3, "b")

    alice = listing(client, ALICE)
    bob = listing(client, BOB)

    assert sorted(i["id"] for i in alice["items"]) == sorted(alice_ids)
    assert all(i["user_id"] == ALICE_ID for i in alice["items"])
    assert alice["total"] == 2 and bob["total"] == 3
    assert listing(client, CAROL)["items"] == []


def test_NTF_006_admin_also_sees_only_their_own_notifications(client):
    seed(client, ALICE_ID, 2)
    seed(client, ADMIN_ID, 1, "admin")

    body = listing(client, ADMIN)

    assert body["total"] == 1
    assert body["items"][0]["user_id"] == ADMIN_ID


def test_NTF_006_newest_first(client):
    ids = seed(client, ALICE_ID, 4)

    items = listing(client, ALICE)["items"]

    assert [i["id"] for i in items] == list(reversed(ids))
    assert [i["created_at"] for i in items] == sorted((i["created_at"] for i in items), reverse=True)


def test_NTF_006_unread_filter_and_unread_count(client):
    ids = seed(client, ALICE_ID, 3)
    client.post(f"/notifications/{ids[1]}/read", headers=ALICE)  # read the middle one

    unread = listing(client, ALICE, unread="true")
    read = listing(client, ALICE, unread="false")
    everything = listing(client, ALICE)

    assert [i["id"] for i in unread["items"]] == [ids[2], ids[0]] and unread["total"] == 2
    assert [i["id"] for i in read["items"]] == [ids[1]] and read["total"] == 1
    assert everything["total"] == 3
    assert (
        unread["unread_count"] == read["unread_count"] == everything["unread_count"] == 2
    )  # independent of the filter


def test_NTF_006_pagination_walks_every_item_exactly_once(client):
    ids = seed(client, ALICE_ID, 5)
    seen = []

    for page, expected_len in ((1, 2), (2, 2), (3, 1), (4, 0)):
        body = listing(client, ALICE, page=page, page_size=2)
        assert (body["page"], body["page_size"], body["total"]) == (page, 2, 5)
        assert len(body["items"]) == expected_len
        seen += [i["id"] for i in body["items"]]

    assert seen == list(reversed(ids))


@pytest.mark.parametrize(
    "params",
    [
        {"page": 0},
        {"page": -1},
        {"page": "x"},
        {"page": "1.5"},
        {"page_size": 0},
        {"page_size": 101},
        {"page_size": "x"},
        {"unread": "maybe"},
    ],
)
def test_NTF_006_invalid_query_params_are_422(client, params):
    response = client.get("/notifications", headers=ALICE, params=params)

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    assert response.json()["error"]["details"][0]["field"] in params


def test_NTF_006_page_size_bounds_are_inclusive(client):
    assert listing(client, ALICE, page_size=1)["page_size"] == 1
    assert listing(client, ALICE, page_size=100)["page_size"] == 100


# ---------------------------------------------------------------- NTF-007 -----------------------------------
def test_NTF_007_mark_read_returns_the_updated_notification(client):
    (nid,) = seed(client, ALICE_ID)

    response = client.post(f"/notifications/{nid}/read", headers=ALICE)

    assert response.status_code == 200
    body = response.json()
    assert body["id"] == nid and body["read"] is True
    assert body["read_at"] == "2026-12-01T10:00:01.123Z"  # the clock tick after the event was recorded
    assert listing(client, ALICE)["unread_count"] == 0


def test_NTF_007_mark_read_is_idempotent_and_keeps_the_first_read_at(client):
    (nid,) = seed(client, ALICE_ID)

    first = client.post(f"/notifications/{nid}/read", headers=ALICE).json()
    second = client.post(f"/notifications/{nid}/read", headers=ALICE)

    assert second.status_code == 200
    assert second.json() == first  # read_at is not bumped by a repeat call


def test_NTF_007_someone_elses_or_unknown_notification_is_404_not_found(client):
    (alice_nid,) = seed(client, ALICE_ID)

    foreign = client.post(f"/notifications/{alice_nid}/read", headers=BOB)
    unknown = client.post(f"/notifications/{uuid.uuid4()}/read", headers=ALICE)

    for response in (foreign, unknown):
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "NOT_FOUND"
    assert foreign.json() == unknown.json()  # no existence leak
    assert listing(client, ALICE)["unread_count"] == 1  # Bob's attempt changed nothing


@pytest.mark.parametrize("bad_id", ["not-a-uuid", "123", "00000000-0000-1000-8000-0000000000a1"])
def test_NTF_007_malformed_id_is_422(client, bad_id):
    response = client.post(f"/notifications/{bad_id}/read", headers=ALICE)

    assert response.status_code == 422
    assert response.json()["error"]["details"][0]["field"] == "notification_id"


def test_NTF_007_admin_can_mark_their_own_notification_read(client):
    (nid,) = seed(client, ADMIN_ID)

    assert client.post(f"/notifications/{nid}/read", headers=ADMIN).status_code == 200
    assert client.post(f"/notifications/{nid}/read", headers=ALICE).status_code == 404


# ---------------------------------------------------------------- NTF-008 -----------------------------------
def test_NTF_008_read_all_marks_only_the_callers_notifications(client):
    seed(client, ALICE_ID, 3)
    seed(client, BOB_ID, 2)

    response = client.post("/notifications/read-all", headers=ALICE)

    assert response.status_code == 200
    assert response.json() == {"updated": 3}
    alice = listing(client, ALICE)
    assert alice["unread_count"] == 0 and all(i["read"] and i["read_at"] for i in alice["items"])
    assert listing(client, BOB)["unread_count"] == 2  # untouched


def test_NTF_008_read_all_counts_only_what_actually_changed(client):
    ids = seed(client, ALICE_ID, 3)
    client.post(f"/notifications/{ids[0]}/read", headers=ALICE)

    assert client.post("/notifications/read-all", headers=ALICE).json() == {"updated": 2}
    assert client.post("/notifications/read-all", headers=ALICE).json() == {"updated": 0}  # idempotent


def test_NTF_008_read_all_with_nothing_to_do_returns_zero(client):
    assert client.post("/notifications/read-all", headers=CAROL).json() == {"updated": 0}


def test_NTF_008_read_all_preserves_earlier_read_at_values(client):
    ids = seed(client, ALICE_ID, 2)
    first_read = client.post(f"/notifications/{ids[0]}/read", headers=ALICE).json()["read_at"]

    client.post("/notifications/read-all", headers=ALICE)

    by_id = {i["id"]: i for i in listing(client, ALICE)["items"]}
    assert by_id[ids[0]]["read_at"] == first_read
    assert by_id[ids[1]]["read_at"] != first_read
