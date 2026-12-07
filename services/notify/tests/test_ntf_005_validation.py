"""NTF-005: POST /internal/events validation -> 422 VALIDATION_ERROR (event_type regex, summary 1..300, title 1..100,
message 1..500, data <= 4 KB, enums, strict types, unknown fields) and nothing is stored."""

import uuid

import pytest

from tests.conftest import ADMIN, ALICE_ID, INTERNAL, event_payload

MISSING = object()
V1_UUID = "00000000-0000-1000-8000-0000000000a1"
NOTE = {"title": "T", "message": "M"}


def build(overrides: dict) -> dict:
    payload = event_payload(recipient_user_id=ALICE_ID, notification=dict(NOTE))
    for key, value in overrides.items():
        if value is MISSING:
            payload.pop(key, None)
        else:
            payload[key] = value
    return payload


INVALID = {
    # event_type: ^[A-Z][A-Z0-9_]{2,63}$
    "event_type_lowercase": ({"event_type": "claim_submitted"}, "event_type"),
    "event_type_too_short": ({"event_type": "AB"}, "event_type"),
    "event_type_too_long": ({"event_type": "A" * 65}, "event_type"),
    "event_type_leading_digit": ({"event_type": "1ABC"}, "event_type"),
    "event_type_with_space": ({"event_type": "AB CD"}, "event_type"),
    "event_type_empty": ({"event_type": ""}, "event_type"),
    "event_type_not_string": ({"event_type": 123}, "event_type"),
    # enums
    "actor_role_unknown": ({"actor_role": "GOD"}, "actor_role"),
    "actor_role_lowercase": ({"actor_role": "client"}, "actor_role"),
    "entity_type_unknown": ({"entity_type": "THING"}, "entity_type"),
    # UUIDs: lowercase UUIDv4 only
    "actor_user_id_not_uuid": ({"actor_user_id": "not-a-uuid"}, "actor_user_id"),
    "actor_user_id_uppercase": ({"actor_user_id": ALICE_ID.upper()}, "actor_user_id"),
    "actor_user_id_wrong_version": ({"actor_user_id": V1_UUID}, "actor_user_id"),
    "actor_user_id_empty": ({"actor_user_id": ""}, "actor_user_id"),
    "entity_id_not_uuid": ({"entity_id": "123"}, "entity_id"),
    "recipient_not_uuid": ({"recipient_user_id": "alice"}, "recipient_user_id"),
    "recipient_not_string": ({"recipient_user_id": 5}, "recipient_user_id"),
    # summary 1..300
    "summary_empty": ({"summary": ""}, "summary"),
    "summary_too_long": ({"summary": "x" * 301}, "summary"),
    "summary_not_string": ({"summary": 123}, "summary"),  # strict: no int -> str coercion
    # notification {title 1..100, message 1..500}
    "title_empty": ({"notification": {"title": "", "message": "M"}}, "notification.title"),
    "title_too_long": ({"notification": {"title": "t" * 101, "message": "M"}}, "notification.title"),
    "message_empty": ({"notification": {"title": "T", "message": ""}}, "notification.message"),
    "message_too_long": ({"notification": {"title": "T", "message": "m" * 501}}, "notification.message"),
    "notification_missing_message": ({"notification": {"title": "T"}}, "notification.message"),
    "notification_unknown_field": (
        {"notification": {"title": "T", "message": "M", "channel": "email"}},
        "notification.channel",
    ),
    "notification_not_object": ({"notification": "hello"}, "notification"),
    # data: object, <= 4 KB serialized
    "data_not_object_list": ({"data": []}, "data"),
    "data_not_object_string": ({"data": "x"}, "data"),
    "data_null": ({"data": None}, "data"),
    "data_over_4kb": ({"data": {"k": "x" * 4089}}, "data"),  # compact JSON = 4097 bytes
    # required keys (actor_user_id / entity_id are nullable but NOT optional)
    **{
        f"missing_{k}": ({k: MISSING}, k)
        for k in ("event_type", "actor_user_id", "actor_role", "entity_type", "entity_id", "summary", "data")
    },
    # unknown top-level fields
    "unknown_field": ({"severity": "high"}, "severity"),
    "unknown_field_id": ({"id": str(uuid.uuid4())}, "id"),
}


@pytest.mark.parametrize(("overrides", "field"), list(INVALID.values()), ids=list(INVALID))
def test_NTF_005_invalid_payload_is_422_naming_the_field_and_stores_nothing(client, overrides, field):
    response = client.post("/internal/events", json=build(overrides), headers=INTERNAL)

    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "VALIDATION_ERROR"
    assert field in {d["field"] for d in error["details"]}, error["details"]
    assert all(d["issue"] for d in error["details"])
    assert client.get("/audit/events", headers=ADMIN).json()["total"] == 0
    assert client.get("/notifications", headers={**ADMIN}).json()["total"] == 0


def test_NTF_005_body_that_is_not_an_object_is_422(client):
    for body in ([], "text", 5, None):
        response = client.post("/internal/events", json=body, headers=INTERNAL)
        assert response.status_code == 422, body
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"


@pytest.mark.parametrize(
    "overrides",
    [
        {"event_type": "ABC"},  # 3 chars: lower bound
        {"event_type": "A" + "B" * 63},  # 64 chars: upper bound
        {"event_type": "CLAIM_PAID_2"},
        {"summary": "x"},
        {"summary": "x" * 300},
        {"notification": {"title": "t" * 100, "message": "m" * 500}},
        {"notification": {"title": "t", "message": "m"}},
        {"data": {"k": "x" * 4088}},  # compact JSON = exactly 4096 bytes
        {"data": {}},
        {"actor_user_id": None, "entity_id": None, "recipient_user_id": None, "notification": None},
        {"actor_role": "SYSTEM", "entity_type": "PAYOUT"},
    ],
)
def test_NTF_005_boundary_values_are_accepted(client, overrides):
    response = client.post("/internal/events", json=build(overrides), headers=INTERNAL)

    assert response.status_code == 201, response.text


def test_NTF_005_data_size_counts_bytes_not_characters(client):
    ok = {"k": "é" * 2040}  # 2040 two-byte chars = 4080 bytes + 8 overhead = 4088 <= 4096
    too_big = {"k": "é" * 2045}  # 4090 + 8 = 4098 > 4096 although only ~2050 characters

    assert client.post("/internal/events", json=build({"data": ok}), headers=INTERNAL).status_code == 201
    assert client.post("/internal/events", json=build({"data": too_big}), headers=INTERNAL).status_code == 422
