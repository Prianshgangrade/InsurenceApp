"""NTF-003: POST /internal/events stores one audit event -> 201 {audit_event_id, notification_id: null}.
NTF-004: a notification is created iff BOTH recipient_user_id and notification are non-null."""

import asyncio
import uuid
from datetime import UTC, datetime

import pytest

from app.domain.events import plan_event
from app.domain.timeutil import parse_iso, to_iso, utc_now
from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB, BOB_ID, INTERNAL, event_payload, notify_payload

UUID4 = "00000000-0000-4000-8000-0000000000"


# ---------------------------------------------------------------- NTF-003 -----------------------------------
def test_NTF_003_event_is_stored_and_acknowledged_with_exact_shape(client):
    payload = event_payload(
        data={"from_status": "UNDER_REVIEW", "to_status": "APPROVED", "nested": {"a": [1, 2, {"b": None}]}}
    )

    response = client.post("/internal/events", json=payload, headers=INTERNAL)

    assert response.status_code == 201
    ack = response.json()
    assert set(ack) == {"audit_event_id", "notification_id"}
    assert ack["notification_id"] is None
    assert uuid.UUID(ack["audit_event_id"]).version == 4
    stored = client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json()
    assert stored == {
        "id": ack["audit_event_id"],
        "event_type": payload["event_type"],
        "actor_user_id": payload["actor_user_id"],
        "actor_role": "CLIENT",
        "entity_type": "CLAIM",
        "entity_id": payload["entity_id"],
        "summary": "Claim submitted",
        "data": payload["data"],  # nested structure preserved exactly
        "request_id": stored["request_id"],
        "created_at": "2026-12-01T10:00:00.123Z",  # first clock tick of the stepping test clock, ms precision + Z
    }


def test_NTF_003_every_call_writes_exactly_one_new_audit_event(client):
    for _ in range(3):
        assert client.post("/internal/events", json=event_payload(), headers=INTERNAL).status_code == 201

    page = client.get("/audit/events", headers=ADMIN).json()

    assert page["total"] == 3
    assert len({e["id"] for e in page["items"]}) == 3


def test_NTF_003_events_with_unknown_actor_or_entity_are_accepted(client):
    """AUTH_LOGIN_FAILED shape (02 §7): ANONYMOUS actor, null ids, data.email."""
    payload = event_payload(
        event_type="AUTH_LOGIN_FAILED",
        actor_user_id=None,
        actor_role="ANONYMOUS",
        entity_type="USER",
        entity_id=None,
        summary="Login failed",
        data={"email": "nobody@example.com"},
    )

    ack = client.post("/internal/events", json=payload, headers=INTERNAL).json()
    stored = client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json()

    assert stored["actor_user_id"] is None and stored["entity_id"] is None
    assert stored["actor_role"] == "ANONYMOUS"
    assert stored["data"] == {"email": "nobody@example.com"}


def test_NTF_003_internal_route_ignores_user_headers(client):
    ack_without = client.post("/internal/events", json=event_payload(), headers=INTERNAL)
    ack_as_client = client.post(
        "/internal/events", json=event_payload(), headers=ALICE
    )  # a CLIENT identity changes nothing

    assert ack_without.status_code == ack_as_client.status_code == 201


def test_NTF_003_plan_event_is_pure_and_deterministic():
    now = datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)
    ids = iter(["audit-id", "notif-id"])
    payload = {**event_payload(), "recipient_user_id": ALICE_ID, "notification": {"title": "T", "message": "M"}}

    plan = plan_event(payload, request_id="rid-1", now=now, new_id=lambda: next(ids))

    assert plan.audit["id"] == "audit-id" and plan.audit["request_id"] == "rid-1" and plan.audit["created_at"] == now
    assert plan.notification is not None
    assert plan.notification["id"] == "notif-id"
    assert plan.notification["created_at"] == now  # same instant as the audit record
    assert plan.audit["data"] is not payload["data"]  # defensive copy


def test_NTF_003_timestamps_are_iso_utc_with_milliseconds_and_z():
    value = datetime(2026, 12, 1, 10, 15, 30, 123456, tzinfo=UTC)

    assert to_iso(value) == "2026-12-01T10:15:30.123Z"  # truncated to ms, never rounded up
    assert to_iso(datetime(2026, 12, 1, 10, 15, 30, 5000)) == "2026-12-01T10:15:30.005Z"  # naive is treated as UTC
    assert parse_iso("2026-12-01T10:15:30.123Z") == datetime(2026, 12, 1, 10, 15, 30, 123000, tzinfo=UTC)
    assert utc_now().microsecond % 1000 == 0
    for bad in ("2026-12-01", "2026-12-01T10:15:30Z", "2026-12-01T10:15:30.123+00:00", "2026-13-45T10:15:30.123Z", ""):
        with pytest.raises(ValueError):
            parse_iso(bad)


def test_NTF_003_mongo_documents_use_underscore_id_and_native_dates():
    """The real MongoRepository on the in-process emulator: `_id` is the UUID string, dates are BSON datetimes."""
    from fastapi.testclient import TestClient
    from mongomock_motor import AsyncMongoMockClient

    from app.main import create_app
    from app.repo.mongo import MongoRepository
    from tests.conftest import SteppingClock, make_settings

    mock = AsyncMongoMockClient(tz_aware=True)
    repo = MongoRepository(mock, mock["notify_db"])
    with TestClient(create_app(make_settings(), repo, SteppingClock())) as client:
        ack = client.post("/internal/events", json=notify_payload(ALICE_ID), headers=INTERNAL).json()

    audit = asyncio.run(mock["notify_db"]["audit_events"].find_one({}))
    note = asyncio.run(mock["notify_db"]["notifications"].find_one({}))
    assert audit["_id"] == ack["audit_event_id"] and "id" not in audit
    assert note["_id"] == ack["notification_id"] and "id" not in note
    assert isinstance(audit["created_at"], datetime) and audit["created_at"].tzinfo is not None
    assert note["read"] is False and note["read_at"] is None


# ---------------------------------------------------------------- NTF-004 -----------------------------------
def test_NTF_004_notification_is_created_when_recipient_and_notification_are_both_present(client):
    payload = notify_payload(ALICE_ID, title="Claim received", message="We got your claim CLM-1.")

    ack = client.post("/internal/events", json=payload, headers=INTERNAL).json()

    assert uuid.UUID(ack["notification_id"]).version == 4
    assert ack["notification_id"] != ack["audit_event_id"]
    items = client.get("/notifications", headers=ALICE).json()["items"]
    assert items == [
        {
            "id": ack["notification_id"],
            "user_id": ALICE_ID,
            "event_type": payload["event_type"],
            "title": "Claim received",
            "message": "We got your claim CLM-1.",
            "entity_type": "CLAIM",
            "entity_id": payload["entity_id"],
            "read": False,
            "read_at": None,
            "created_at": "2026-12-01T10:00:00.123Z",
        }
    ]


@pytest.mark.parametrize(
    "overrides",
    [
        {"recipient_user_id": ALICE_ID},  # recipient but no notification
        {"notification": {"title": "T", "message": "M"}},  # notification but no recipient
        {"recipient_user_id": None, "notification": {"title": "T", "message": "M"}},
        {"recipient_user_id": ALICE_ID, "notification": None},
        {"recipient_user_id": None, "notification": None},
        {},
    ],
)
def test_NTF_004_no_notification_unless_both_are_non_null(client, overrides):
    ack = client.post("/internal/events", json=event_payload(**overrides), headers=INTERNAL).json()

    assert ack["notification_id"] is None
    assert client.get("/notifications", headers=ALICE).json()["total"] == 0
    assert client.get("/audit/events", headers=ADMIN).json()["total"] == 1  # the audit event is written regardless


def test_NTF_004_notification_goes_only_to_the_recipient(client):
    client.post("/internal/events", json=notify_payload(ALICE_ID), headers=INTERNAL)

    assert client.get("/notifications", headers=ALICE).json()["total"] == 1
    assert client.get("/notifications", headers=BOB).json()["total"] == 0
    assert client.get("/notifications", headers=ADMIN).json()["total"] == 0


def test_NTF_004_audit_event_and_notification_share_one_instant(client):
    ack = client.post("/internal/events", json=notify_payload(BOB_ID), headers=INTERNAL).json()

    audit = client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json()
    note = client.get("/notifications", headers=BOB).json()["items"][0]

    assert audit["created_at"] == note["created_at"]
    assert note["event_type"] == audit["event_type"] and note["entity_id"] == audit["entity_id"]
