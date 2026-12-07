"""Shared fixtures. Every API test runs against a real SQLite file in tmp_path (no store mocks); Notify is replaced by
an httpx MockTransport that records the events the service sends."""

import json
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app

INTERNAL_KEY = "test-internal-key"
KEY = Fernet.generate_key().decode()
OTHER_KEY = Fernet.generate_key().decode()
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")
BOB = as_user(BOB_ID, "CLIENT")

PROFILE: dict[str, Any] = {
    "full_name": "Alice Sharma",
    "date_of_birth": "1990-05-17",
    "phone": "9876543210",
    "email": "alice@example.com",
    "pan": "ABCDE1234F",
    "aadhaar_last4": "1234",
    "address": {"line1": "12 MG Road", "city": "Bengaluru", "state": "Karnataka", "pincode": "560001"},
}
MASKED: dict[str, Any] = {
    "full_name": "A**** S*****",
    "date_of_birth": "1990-**-**",
    "phone": "******3210",
    "email": "a***@example.com",
    "pan": "ABCDE****F",
    "aadhaar_last4": "XXXX XXXX 1234",
    "address": {"line1": "12 ***", "city": "Bengaluru", "state": "Karnataka", "pincode": "560***"},
}
# every plaintext PII value of PROFILE (used to prove nothing leaks)
NEEDLES = [
    "Alice",
    "Sharma",
    "9876543210",
    "alice@example.com",
    "ABCDE1234F",
    "MG Road",
    "Bengaluru",
    "560001",
    "1990-05-17",
]

# what must never appear in a masked API response (city and state are shown as is, by contract)
HIDDEN = [n for n in NEEDLES if n != "Bengaluru"]


@dataclass
class FakeNotify:
    status: int = 201
    raises: bool = False
    events: list[dict[str, Any]] = field(default_factory=list)
    headers: list[httpx.Headers] = field(default_factory=list)

    def handler(self, request: httpx.Request) -> httpx.Response:
        if self.raises:
            raise httpx.ConnectError("notify is down")
        self.events.append(json.loads(request.content))
        self.headers.append(request.headers)
        return httpx.Response(self.status, json={"audit_event_id": "x", "notification_id": None})


@dataclass
class Clock:
    now: datetime = datetime(2026, 12, 2, 10, 0, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


@dataclass
class Env:
    client: TestClient
    notify: FakeNotify
    settings: Settings
    clock: Clock
    db_path: Path


def make_settings(db_path: str, **over: Any) -> Settings:
    kwargs: dict[str, Any] = {
        "internal_api_key": INTERNAL_KEY,
        "profile_database_path": db_path,
        "pii_encryption_key": KEY,
        **over,
    }
    return Settings(_env_file=None, **kwargs)


@pytest.fixture
def make_env(tmp_path: Path) -> Iterator[Callable[..., Env]]:
    stack = ExitStack()

    def _make(**settings_kw: Any) -> Env:
        db_path = tmp_path / "profile.sqlite3"
        settings = make_settings(str(db_path), **settings_kw)
        notify, clock = FakeNotify(), Clock()
        app = create_app(settings, notify_transport=httpx.MockTransport(notify.handler), clock=clock)
        return Env(stack.enter_context(TestClient(app)), notify, settings, clock, db_path)

    yield _make
    stack.close()


@pytest.fixture
def env(make_env: Callable[..., Env]) -> Env:
    return make_env()


def save(env: Env, headers: dict[str, str] = ALICE, **overrides: Any):
    return env.client.put("/profile", json={**PROFILE, **overrides}, headers=headers)
