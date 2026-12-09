"""NTF-011: RBAC (CLIENT 403 on /audit/*, nothing public except /health, role check precedes validation).
NTF-012: audit_events is append-only (no update/delete route or code path); 03 §6 indexes created idempotently."""

import asyncio
import inspect
import uuid

import pytest

from app.main import create_app
from app.repo.base import Repository
from app.repo.mongo import INDEXES, MongoRepository
from tests.conftest import ADMIN, ALICE, BOB, INTERNAL, SteppingClock, event_payload, make_settings, notify_payload
from tests.fakes import InMemoryRepository

AUDIT_ID = str(uuid.uuid4())


# ---------------------------------------------------------------- NTF-011 -----------------------------------
@pytest.mark.parametrize("path", ["/audit/events", f"/audit/events/{AUDIT_ID}"])
def test_NTF_011_client_is_forbidden_on_audit_routes(client, path):
    for headers in (ALICE, BOB):
        response = client.get(path, headers=headers)

        assert response.status_code == 403
        assert response.json() == {"error": {"code": "FORBIDDEN", "message": "ADMIN role required"}}


@pytest.mark.parametrize(
    "path",
    [
        "/audit/events?page=0",
        "/audit/events?entity_type=THING",
        "/audit/events?from=garbage",
        "/audit/events/not-a-uuid",
    ],
)
def test_NTF_011_role_check_runs_before_validation_and_lookup(client, path):
    """02 §0 order: 401 -> 403 -> 422 -> 404. A CLIENT never learns whether their query was even well-formed."""
    assert client.get(path, headers=ALICE).status_code == 403
    assert client.get(path, headers=ADMIN).status_code in (404, 422)


def test_NTF_011_admin_is_allowed_on_audit_routes(client):
    ack = client.post("/internal/events", json=event_payload(), headers=INTERNAL).json()

    assert client.get("/audit/events", headers=ADMIN).status_code == 200
    assert client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).status_code == 200


def test_NTF_011_both_roles_may_use_their_own_notifications(client):
    for headers in (ALICE, ADMIN):
        assert client.get("/notifications", headers=headers).status_code == 200
        assert client.post("/notifications/read-all", headers=headers).status_code == 200


def test_NTF_011_user_routes_without_identity_are_401_not_403(client):
    assert client.get("/audit/events", headers=INTERNAL).status_code == 401
    assert client.get("/notifications", headers=INTERNAL).status_code == 401


def test_NTF_011_no_route_is_public_except_get_health(client):
    """Walk the real route table: every registered path, with every declared method, rejects a keyless call."""
    probe = {"id": AUDIT_ID, "event_id": AUDIT_ID, "notification_id": AUDIT_ID}
    for route in client.app.routes:
        path = getattr(route, "path", None)
        if not path or path in ("/health",):
            continue
        concrete = path
        for name, value in probe.items():
            concrete = concrete.replace("{" + name + "}", value)
        for method in getattr(route, "methods", None) or []:
            if method in ("HEAD", "OPTIONS"):
                continue
            assert client.request(method, concrete).status_code == 401, (
                f"{method} {path} is reachable without X-Internal-Key"
            )


def test_NTF_011_internal_events_is_not_reachable_with_a_user_identity_alone(client):
    response = client.post(
        "/internal/events", json=event_payload(), headers={"X-User-Id": ADMIN["X-User-Id"], "X-User-Role": "ADMIN"}
    )

    assert response.status_code == 401


# ---------------------------------------------------------------- NTF-012 -----------------------------------
def test_NTF_012_no_update_or_delete_route_exists_anywhere(client):
    for route in client.app.routes:
        methods = set(getattr(route, "methods", None) or [])
        assert not methods & {"PUT", "PATCH", "DELETE"}, f"{route.path} exposes {methods}"
        if getattr(route, "path", "").startswith("/audit"):
            assert methods <= {"GET", "HEAD"}, f"{route.path} must be read-only"


@pytest.mark.parametrize("method", ["PUT", "PATCH", "DELETE", "POST"])
def test_NTF_012_audit_events_cannot_be_modified_over_http(client, method):
    ack = client.post("/internal/events", json=event_payload(summary="original"), headers=INTERNAL).json()
    url = f"/audit/events/{ack['audit_event_id']}"

    response = client.request(method, url, json={"summary": "tampered"}, headers=ADMIN)

    assert response.status_code == 404  # no such route
    stored = client.get(url, headers=ADMIN).json()
    assert stored["summary"] == "original"
    assert client.get("/audit/events", headers=ADMIN).json()["total"] == 1


def test_NTF_012_storage_port_has_no_audit_update_or_delete_operation():
    audit_ops = [n for n in dir(Repository) if not n.startswith("_") and "audit" in n]

    assert sorted(audit_ops) == ["get_audit_event", "insert_audit_event", "list_audit_events"]
    for implementation in (MongoRepository, InMemoryRepository):
        public = [n for n, _ in inspect.getmembers(implementation, inspect.isfunction) if not n.startswith("_")]
        assert not [
            n for n in public if "audit" in n and n.split("_")[0] in {"update", "delete", "remove", "replace", "purge"}
        ]


def test_NTF_012_audit_events_are_never_changed_by_notification_activity(client):
    ack = client.post("/internal/events", json=notify_payload(ALICE["X-User-Id"]), headers=INTERNAL).json()
    before = client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json()

    client.post(f"/notifications/{ack['notification_id']}/read", headers=ALICE)
    client.post("/notifications/read-all", headers=ALICE)

    assert client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json() == before


def test_NTF_012_bootstrap_creates_the_03_indexes_and_is_idempotent():
    from mongomock_motor import AsyncMongoMockClient

    mock = AsyncMongoMockClient(tz_aware=True)
    repo = MongoRepository(mock, mock["notify_db"])

    asyncio.run(repo.bootstrap())
    asyncio.run(repo.bootstrap())  # second run must neither fail nor duplicate

    expected = {
        "audit_events": {
            "created_at_desc": [("created_at", -1)],
            "entity_created": [("entity_type", 1), ("entity_id", 1), ("created_at", -1)],
            "actor_created": [("actor_user_id", 1), ("created_at", -1)],
            "event_type_created": [("event_type", 1), ("created_at", -1)],
        },
        "notifications": {
            "user_read_created": [("user_id", 1), ("read", 1), ("created_at", -1)],
            "created_id_asc": [("created_at", 1), ("_id", 1)],  # the feed (03 section 10 note, 02 section 6)
        },
    }
    for collection, wanted in expected.items():
        info = asyncio.run(mock["notify_db"][collection].index_information())
        got = {name: [tuple(k) for k in spec["key"]] for name, spec in info.items() if name != "_id_"}
        assert got == wanted, collection
    assert len(INDEXES) == sum(len(v) for v in expected.values())


def test_NTF_012_startup_bootstraps_and_health_retries_when_the_database_was_down():
    from fastapi.testclient import TestClient

    class FlakyRepo(InMemoryRepository):
        async def bootstrap(self) -> None:
            await super().bootstrap()
            if self.bootstrap_calls == 1:
                raise ConnectionError("mongo not reachable yet")

    repo = FlakyRepo()
    with TestClient(create_app(make_settings(), repo, SteppingClock())) as client:
        assert repo.bootstrap_calls == 1 and client.app.state.bootstrapped is False  # service started anyway

        assert client.get("/health").status_code == 200  # database "came back": health finishes the bootstrap

        assert repo.bootstrap_calls == 2 and client.app.state.bootstrapped is True
        client.get("/health")
        assert repo.bootstrap_calls == 2  # and does not repeat it


def test_NTF_012_startup_bootstraps_once_when_the_database_is_up():
    from fastapi.testclient import TestClient

    repo = InMemoryRepository()
    with TestClient(create_app(make_settings(), repo, SteppingClock())) as client:
        assert repo.bootstrap_calls == 1 and client.app.state.bootstrapped is True
    assert repo.closed is False  # an injected repository is owned by the caller, not closed by the app
