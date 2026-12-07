"""Shared fixtures. Every API test runs against each storage backend:

memory     - tests/fakes.py (fast, no dependencies)
mongomock  - the REAL MongoRepository (queries, indexes, _id mapping) on an in-process Mongo emulator
live       - the real MongoRepository on a real MongoDB; only when NOTIFY_TEST_MONGO_URL is set (never by default)
"""

import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.repo.mongo import MongoRepository
from tests.fakes import InMemoryRepository

INTERNAL_KEY = "test-internal-key"
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
CAROL_ID = "00000000-0000-4000-8000-0000000000a3"
LIVE_URL = os.environ.get("NOTIFY_TEST_MONGO_URL")
BACKENDS = ["memory", "mongomock", *(["live"] if LIVE_URL else [])]

INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")
BOB = as_user(BOB_ID, "CLIENT")
CAROL = as_user(CAROL_ID, "CLIENT")


class SteppingClock:
    """Deterministic clock: every call returns a time `step` later (default 1 s), starting at .123 s so the
    millisecond formatting is exercised."""

    def __init__(self, start: datetime | None = None, step: timedelta = timedelta(seconds=1)):
        self.now = start or datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)
        self.step = step

    def __call__(self) -> datetime:
        current, self.now = self.now, self.now + self.step
        return current


def make_settings(url: str = "mongodb://unused.invalid/notify_db") -> Settings:
    return Settings(_env_file=None, internal_api_key=INTERNAL_KEY, notify_mongo_url=url, port=8005, log_level="info")


@pytest.fixture
def clock() -> SteppingClock:
    return SteppingClock()


@pytest.fixture(params=BACKENDS)
def client(request: pytest.FixtureRequest, clock: SteppingClock) -> Iterator[TestClient]:
    backend = request.param
    if backend == "memory":
        app = create_app(make_settings(), InMemoryRepository(), clock)
    elif backend == "mongomock":
        from mongomock_motor import AsyncMongoMockClient

        mock = AsyncMongoMockClient(tz_aware=True)
        app = create_app(make_settings(), MongoRepository(mock, mock["notify_db"]), clock)
    else:  # live: the app creates its own client inside its event loop; wipe the two collections first
        from pymongo import MongoClient

        with MongoClient(LIVE_URL, tz_aware=True) as sync:
            db = sync.get_default_database(default="notify_db")
            db["audit_events"].delete_many({})
            db["notifications"].delete_many({})
        app = create_app(make_settings(LIVE_URL), None, clock)
    with TestClient(app) as test_client:  # `with` runs the lifespan (index bootstrap)
        test_client.backend = backend  # type: ignore[attr-defined]
        yield test_client


def event_payload(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "event_type": "CLAIM_SUBMITTED",
        "actor_user_id": ALICE_ID,
        "actor_role": "CLIENT",
        "entity_type": "CLAIM",
        "entity_id": str(uuid.uuid4()),
        "summary": "Claim submitted",
        "data": {"from_status": None, "to_status": "SUBMITTED"},
    }
    payload.update(overrides)
    return payload


def post_event(client: TestClient, headers: dict[str, str] | None = None, **overrides: Any) -> dict[str, Any]:
    response = client.post("/internal/events", json=event_payload(**overrides), headers=headers or INTERNAL)
    assert response.status_code == 201, response.text
    return response.json()


def notify_payload(
    recipient: str, title: str = "Claim received", message: str = "We got your claim.", **overrides: Any
) -> dict:
    return event_payload(recipient_user_id=recipient, notification={"title": title, "message": message}, **overrides)
