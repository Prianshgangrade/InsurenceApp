"""NTF-009: GET /audit/events (filters, inclusive from/to, pagination, newest first).
NTF-010: GET /audit/events/{id}."""

import uuid

import pytest

from tests.conftest import ADMIN, ADMIN_ID, ALICE_ID, BOB_ID, INTERNAL, event_payload

CLAIM_A = "11111111-1111-4111-8111-111111111111"
CLAIM_B = "22222222-2222-4222-8222-222222222222"
POLICY_P = "33333333-3333-4333-8333-333333333333"
T0 = "2026-12-01T10:00:00.123Z"  # the stepping test clock ticks once per recorded event, 1 s apart


def seed_audit(client) -> list[dict]:
    """Six events, e0..e5 at T0 + 0..5 s (oldest first)."""
    specs = [
        dict(
            event_type="CLAIM_SUBMITTED",
            entity_type="CLAIM",
            entity_id=CLAIM_A,
            actor_user_id=ALICE_ID,
            actor_role="CLIENT",
        ),
        dict(
            event_type="CLAIM_UNDER_REVIEW",
            entity_type="CLAIM",
            entity_id=CLAIM_A,
            actor_user_id=ADMIN_ID,
            actor_role="ADMIN",
        ),
        dict(
            event_type="CLAIM_APPROVED",
            entity_type="CLAIM",
            entity_id=CLAIM_A,
            actor_user_id=ADMIN_ID,
            actor_role="ADMIN",
        ),
        dict(
            event_type="CLAIM_SUBMITTED",
            entity_type="CLAIM",
            entity_id=CLAIM_B,
            actor_user_id=BOB_ID,
            actor_role="CLIENT",
        ),
        dict(
            event_type="POLICY_ACTIVATED",
            entity_type="POLICY",
            entity_id=POLICY_P,
            actor_user_id=None,
            actor_role="SYSTEM",
        ),
        dict(
            event_type="QUOTE_CREATED",
            entity_type="QUOTE",
            entity_id=str(uuid.uuid4()),
            actor_user_id=ALICE_ID,
            actor_role="CLIENT",
        ),
    ]
    events = []
    for spec in specs:
        ack = client.post("/internal/events", json=event_payload(**spec), headers=INTERNAL).json()
        events.append({**spec, "id": ack["audit_event_id"]})
    return events


def audit(client, **params) -> dict:
    response = client.get("/audit/events", headers=ADMIN, params=params)
    assert response.status_code == 200, response.text
    return response.json()


def ids(body: dict) -> list[str]:
    return [i["id"] for i in body["items"]]


# ---------------------------------------------------------------- NTF-009 -----------------------------------
def test_NTF_009_list_has_exact_page_shape_and_is_newest_first(client):
    events = seed_audit(client)

    body = audit(client)

    assert set(body) == {"items", "page", "page_size", "total"}
    assert (body["page"], body["page_size"], body["total"]) == (1, 20, 6)
    assert ids(body) == [e["id"] for e in reversed(events)]
    assert body["items"][-1]["created_at"] == T0
    assert set(body["items"][0]) == {
        "id",
        "event_type",
        "actor_user_id",
        "actor_role",
        "entity_type",
        "entity_id",
        "summary",
        "data",
        "request_id",
        "created_at",
    }


@pytest.mark.parametrize(
    ("params", "expected"),
    [
        ({"event_type": "CLAIM_SUBMITTED"}, [3, 0]),
        ({"entity_type": "CLAIM"}, [3, 2, 1, 0]),
        ({"entity_type": "POLICY"}, [4]),
        ({"entity_id": CLAIM_A}, [2, 1, 0]),
        ({"actor_user_id": ADMIN_ID}, [2, 1]),
        ({"actor_user_id": ALICE_ID}, [5, 0]),
        ({"event_type": "CLAIM_SUBMITTED", "entity_id": CLAIM_A}, [0]),  # filters combine with AND
        ({"entity_type": "CLAIM", "actor_user_id": ADMIN_ID, "event_type": "CLAIM_APPROVED"}, [2]),
        ({"event_type": "NOPE_EVENT"}, []),
        ({"entity_id": str(uuid.uuid4())}, []),
    ],
)
def test_NTF_009_filters(client, params, expected):
    events = seed_audit(client)

    body = audit(client, **params)

    assert ids(body) == [events[i]["id"] for i in expected]
    assert body["total"] == len(expected)


def test_NTF_009_from_and_to_are_inclusive_bounds(client):
    events = seed_audit(client)  # e_k at 10:00:0k.123
    at = lambda k: f"2026-12-01T10:00:0{k}.123Z"  # noqa: E731

    assert ids(audit(client, **{"from": at(2)})) == [events[i]["id"] for i in (5, 4, 3, 2)]  # >= from (inclusive)
    assert ids(audit(client, to=at(2))) == [events[i]["id"] for i in (2, 1, 0)]  # <= to (inclusive)
    assert ids(audit(client, **{"from": at(1), "to": at(3)})) == [events[i]["id"] for i in (3, 2, 1)]
    assert ids(audit(client, **{"from": at(2), "to": at(2)})) == [events[2]["id"]]  # a single instant
    assert (
        ids(audit(client, **{"from": "2026-12-01T10:00:02.124Z", "to": "2026-12-01T10:00:02.999Z"})) == []
    )  # between ticks
    assert ids(audit(client, **{"from": at(4), "to": at(1)})) == []  # inverted range is simply empty
    assert audit(client, **{"from": "2999-01-01T00:00:00.000Z"})["total"] == 0


def test_NTF_009_time_range_combines_with_other_filters(client):
    events = seed_audit(client)

    body = audit(client, entity_id=CLAIM_A, **{"from": "2026-12-01T10:00:01.123Z"})

    assert ids(body) == [events[2]["id"], events[1]["id"]]


def test_NTF_009_pagination_walks_every_event_exactly_once(client):
    events = seed_audit(client)
    seen = []

    for page, expected_len in ((1, 4), (2, 2), (3, 0)):
        body = audit(client, page=page, page_size=4)
        assert (body["page"], body["page_size"], body["total"]) == (page, 4, 6)
        assert len(body["items"]) == expected_len
        seen += ids(body)

    assert seen == [e["id"] for e in reversed(events)]


def test_NTF_009_pagination_applies_after_filtering(client):
    events = seed_audit(client)

    body = audit(client, entity_type="CLAIM", page=2, page_size=3)

    assert ids(body) == [events[0]["id"]] and body["total"] == 4


@pytest.mark.parametrize(
    ("params", "field"),
    [
        ({"entity_type": "THING"}, "entity_type"),
        ({"entity_id": "not-a-uuid"}, "entity_id"),
        ({"entity_id": ALICE_ID.upper()}, "entity_id"),  # contains hex letters, so upper() differs
        ({"actor_user_id": "123"}, "actor_user_id"),
        ({"from": "garbage"}, "from"),
        ({"from": "2026-12-01"}, "from"),
        ({"from": "2026-12-01T10:00:00Z"}, "from"),  # milliseconds are mandatory
        ({"from": "2026-12-01T10:00:00.123+00:00"}, "from"),
        ({"to": "2026-13-45T10:00:00.123Z"}, "to"),  # well-formed but impossible date
        ({"to": "not-a-date"}, "to"),
        ({"event_type": ""}, "event_type"),
        ({"page": 0}, "page"),
        ({"page_size": 101}, "page_size"),
    ],
)
def test_NTF_009_invalid_filters_are_422(client, params, field):
    response = client.get("/audit/events", headers=ADMIN, params=params)

    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "VALIDATION_ERROR"
    assert field in {d["field"] for d in error["details"]}


def test_NTF_009_empty_log_is_an_empty_page_not_an_error(client):
    assert audit(client) == {"items": [], "page": 1, "page_size": 20, "total": 0}


# ---------------------------------------------------------------- NTF-010 -----------------------------------
def test_NTF_010_get_returns_the_full_audit_event(client):
    events = seed_audit(client)

    response = client.get(f"/audit/events/{events[2]['id']}", headers=ADMIN)

    assert response.status_code == 200
    body = response.json()
    assert body["id"] == events[2]["id"]
    assert (body["event_type"], body["entity_type"], body["entity_id"]) == ("CLAIM_APPROVED", "CLAIM", CLAIM_A)
    assert (body["actor_user_id"], body["actor_role"]) == (ADMIN_ID, "ADMIN")
    assert body["created_at"] == "2026-12-01T10:00:02.123Z"
    assert body["data"] == {"from_status": None, "to_status": "SUBMITTED"}


def test_NTF_010_unknown_id_is_404_not_found(client):
    seed_audit(client)

    response = client.get(f"/audit/events/{uuid.uuid4()}", headers=ADMIN)

    assert response.status_code == 404
    assert response.json() == {"error": {"code": "NOT_FOUND", "message": "Audit event not found"}}


@pytest.mark.parametrize("bad_id", ["not-a-uuid", "42", "00000000-0000-1000-8000-0000000000a1"])
def test_NTF_010_malformed_id_is_422(client, bad_id):
    response = client.get(f"/audit/events/{bad_id}", headers=ADMIN)

    assert response.status_code == 422
    assert response.json()["error"]["details"][0]["field"] == "event_id"
