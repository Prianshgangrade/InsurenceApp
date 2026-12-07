"""Shared fixtures. Every API test runs against a real SQLite file in tmp_path (no mocks of the store), with Notify
replaced by an httpx MockTransport that records the events the service sends."""

import json
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.domain.embedders import Embedder
from app.domain.generators import Generator
from app.main import create_app
from app.repo.blobs import BlobStore
from app.repo.store import Store
from app.seed import seed

# Tests must never read a developer's real services/rag/.env (real Azure keys would leak into the test run).
Settings.model_config["env_file"] = None

INTERNAL_KEY = "test-internal-key"
ADMIN_ID = "00000000-0000-4000-8000-000000000001"
ALICE_ID = "00000000-0000-4000-8000-0000000000a1"
BOB_ID = "00000000-0000-4000-8000-0000000000a2"
NOW = datetime(2026, 12, 2, 10, 0, 0, tzinfo=UTC)  # fixed clock: the seed documents are all in force on this day

INTERNAL = {"X-Internal-Key": INTERNAL_KEY}


def as_user(user_id: str, role: str) -> dict[str, str]:
    """Headers the gateway would inject for an authenticated caller."""
    return {**INTERNAL, "X-User-Id": user_id, "X-User-Role": role}


ADMIN = as_user(ADMIN_ID, "ADMIN")
ALICE = as_user(ALICE_ID, "CLIENT")
BOB = as_user(BOB_ID, "CLIENT")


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
class FakeSecurity:
    """Stand-in for the Security service's `POST /internal/incidents` (02 §10): records every reported incident."""

    status: int = 201
    raises: bool = False
    timeout: bool = False
    incidents: list[dict[str, Any]] = field(default_factory=list)
    headers: list[httpx.Headers] = field(default_factory=list)

    def handler(self, request: httpx.Request) -> httpx.Response:
        if self.raises:
            raise httpx.ConnectError("security is down")
        if self.timeout:
            raise httpx.ReadTimeout("security is slow")
        self.incidents.append(json.loads(request.content))
        self.headers.append(request.headers)
        return httpx.Response(self.status, json={})


POLICY_ID = "11111111-1111-4111-8111-111111111111"  # Alice's AUTO policy, started 2026-12-01 (wording v2 applies)
OLD_POLICY_ID = "22222222-2222-4222-8222-222222222222"  # Alice's AUTO policy, started 2025-12-15 (wording v1 applies)
HEALTH_POLICY_ID = "33333333-3333-4333-8333-333333333333"
HOME_POLICY_ID = "44444444-4444-4444-8444-444444444444"
CLAIM_ID = "99999999-9999-4999-8999-999999999999"


@dataclass
class FakePolicy:
    """Stand-in for the Policy service's `GET /internal/policies/{id}/coverage` (02 §2 Coverage shape)."""

    coverages: dict[str, dict[str, Any]] = field(default_factory=dict)
    down: bool = False
    timeout: bool = False
    calls: list[tuple[str, str]] = field(default_factory=list)

    def add(self, policy_id: str, product: str = "AUTO", start: str | None = "2026-12-01", **overrides: Any) -> None:
        coverage: dict[str, Any] = {
            "policy_id": policy_id,
            "owner_user_id": ALICE_ID,
            "product_type": product,
            "status": "ACTIVE",
            "covered": True,
            "reason": None,
            "coverage_amount_inr": 500000,
            "deductible_inr": 10000,
            "start_date": start,
            "end_date": "2027-11-30" if start else None,
        }
        self.coverages[policy_id] = {**coverage, **overrides}

    def handler(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("policy is down")
        if self.timeout:
            raise httpx.ReadTimeout("policy is slow")
        policy_id = request.url.path.split("/")[3]
        self.calls.append((policy_id, request.url.params["incident_date"]))
        if policy_id not in self.coverages:
            return httpx.Response(404, json={"error": {"code": "NOT_FOUND", "message": "Policy not found"}})
        return httpx.Response(200, json=self.coverages[policy_id])


def default_policy() -> FakePolicy:
    policy = FakePolicy()
    policy.add(POLICY_ID)
    policy.add(OLD_POLICY_ID, start="2025-12-15", end_date="2026-12-14")
    policy.add(HEALTH_POLICY_ID, product="HEALTH")
    policy.add(HOME_POLICY_ID, product="HOME")
    return policy


@dataclass
class Env:
    client: TestClient
    store: Store
    blobs: BlobStore
    notify: FakeNotify
    settings: Settings
    policy: FakePolicy = field(default_factory=default_policy)
    security: FakeSecurity = field(default_factory=FakeSecurity)


@pytest.fixture
def make_env(tmp_path: Path) -> Iterator[Callable[..., Env]]:
    """Factory: `make_env(generator=...)` returns a running app (lifespan started) on its own SQLite file."""
    stack = ExitStack()

    def _make(
        generator: Generator | None = None,
        embedder: Embedder | None = None,
        blobs: BlobStore | None = None,
        analyzer: Any = None,
        assessor: Any = None,
        policy: FakePolicy | None = None,
        security: FakeSecurity | None = None,
        **settings_kw: Any,
    ) -> Env:
        defaults = {"rag_database_path": str(tmp_path / "rag.sqlite3"), "rag_local_blob_dir": str(tmp_path / "blobs")}
        settings = Settings(internal_api_key=INTERNAL_KEY, **{**defaults, **settings_kw})
        notify = FakeNotify()
        policy = policy or default_policy()
        security = security or FakeSecurity()
        app = create_app(
            settings,
            generator=generator,
            embedder=embedder,
            blobs=blobs,
            notify_transport=httpx.MockTransport(notify.handler),
            clock=lambda: NOW,
            analyzer=analyzer,
            assessor=assessor,
            policy_transport=httpx.MockTransport(policy.handler),
            security_transport=httpx.MockTransport(security.handler),
        )
        client = stack.enter_context(TestClient(app))
        return Env(client, app.state.store, app.state.blobs, notify, settings, policy, security)

    yield _make
    stack.close()


@pytest.fixture
def env(make_env: Callable[..., Env]) -> Env:
    return make_env()


@pytest.fixture
def seeded(env: Env) -> Env:
    seed(env.store, env.blobs)
    return env


def doc_body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "doc_type": "POLICY_CLAUSE",
        "title": "Sample wording",
        "policy_plan_id": None,
        "version": 1,
        "effective_date": "2026-01-01",
        "visibility_role": "PUBLIC",
        "owner_user_id": None,
        "content": "# Sample\n\n## 1. Cover\nWe cover accidental damage to the insured vehicle.\n",
    }
    body.update(overrides)
    return body


def ingest(env: Env, **overrides: Any) -> dict[str, Any]:
    response = env.client.post("/rag/documents", json=doc_body(**overrides), headers=ADMIN)
    assert response.status_code == 201, response.text
    return response.json()


def ask(env: Env, question: str, headers: dict[str, str] = ALICE, **extra: Any) -> dict[str, Any]:
    response = env.client.post("/rag/query", json={"question": question, **extra}, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()
