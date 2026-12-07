"""UWR-002: cross-cutting guard - X-Internal-Key required (401), uniform error shape for 404/422/500, X-Request-Id
echoed + logged, content-type/JSON handling, caller identity for the admin routes."""

import logging
import re
import time
import uuid

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.repo.redis_store import RedisRepository
from tests.conftest import (
    ADMIN,
    ADMIN_ID,
    ALICE,
    INTERNAL,
    INTERNAL_KEY,
    SteppingClock,
    assert_error,
    make_settings,
    request_body,
)

UNKNOWN_ID = str(uuid.uuid4())
PROTECTED_ROUTES = [
    ("POST", "/internal/assessments"),
    ("GET", "/underwriting/assessments"),
    ("GET", f"/underwriting/assessments/{UNKNOWN_ID}"),
    ("GET", "/no/such/route"),  # unknown paths must not reveal that they are unknown
    ("DELETE", f"/underwriting/assessments/{UNKNOWN_ID}"),
]


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_UWR_002_missing_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={"X-User-Id": ADMIN_ID, "X-User-Role": "ADMIN"})

    assert_error(response, 401, "UNAUTHENTICATED")


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_UWR_002_wrong_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={**ADMIN, "X-Internal-Key": INTERNAL_KEY + "x"})

    assert_error(response, 401, "UNAUTHENTICATED")


def test_UWR_002_key_check_runs_before_everything_else(client, store):
    # malformed JSON AND no key: 401 must win (check order, 02 §0)
    response = client.post("/internal/assessments", content="{bad", headers={"Content-Type": "application/json"})

    assert_error(response, 401, "UNAUTHENTICATED")
    # a valid body without the key is not scored or stored either
    assert_error(client.post("/internal/assessments", json=request_body()), 401, "UNAUTHENTICATED")
    assert store.keys("uw:*") == []


def test_UWR_002_internal_route_ignores_user_headers(client):
    no_identity = client.post("/internal/assessments", json=request_body(), headers=INTERNAL)
    as_client = client.post("/internal/assessments", json=request_body(), headers=ALICE)
    garbage_identity = client.post(
        "/internal/assessments", json=request_body(), headers={**INTERNAL, "X-User-Id": "x", "X-User-Role": "ROOT"}
    )

    assert no_identity.status_code == as_client.status_code == garbage_identity.status_code == 201


def test_UWR_002_unknown_route_is_uniform_404(client):
    assert_error(client.get("/no/such/route", headers=ADMIN), 404, "NOT_FOUND")


def test_UWR_002_wrong_method_is_also_uniform_404_not_starlette_405(client):
    assert_error(client.get("/internal/assessments", headers=INTERNAL), 404, "NOT_FOUND")
    assert_error(client.delete(f"/underwriting/assessments/{UNKNOWN_ID}", headers=ADMIN), 404, "NOT_FOUND")
    assert_error(client.post("/underwriting/assessments", json={}, headers=ADMIN), 404, "NOT_FOUND")


def test_UWR_002_validation_error_is_uniform_422_with_field_details(client):
    response = client.post("/internal/assessments", json={}, headers=INTERNAL)
    error = assert_error(response, 422, "VALIDATION_ERROR")

    assert error["details"], "VALIDATION_ERROR must carry details"
    assert all(set(d) == {"field", "issue"} for d in error["details"])
    assert {"product_type", "applicant_age", "requested_by_user_id"} <= {d["field"] for d in error["details"]}
    assert "detail" not in response.json()  # FastAPI's default body never leaks


def test_UWR_002_unhandled_error_is_uniform_500_without_stack_trace(client, monkeypatch, caplog):
    async def boom(_doc, _ms):
        raise RuntimeError("secret-internal-detail")

    monkeypatch.setattr(client.app.state.repo, "save", boom)
    caplog.set_level(logging.INFO, logger="underwriting")

    response = client.post(
        "/internal/assessments", json=request_body(), headers={**INTERNAL, "X-Request-Id": "req-500"}
    )

    error = assert_error(response, 500, "INTERNAL_ERROR")
    assert "secret-internal-detail" not in response.text and "Traceback" not in response.text
    assert error["message"] == "Internal server error"
    assert response.headers["x-request-id"] == "req-500"
    assert any("req-500" in r.getMessage() and r.levelno >= logging.ERROR for r in caplog.records)  # logged server-side


def test_UWR_002_redis_outage_on_write_is_uniform_500_and_fast():
    app = create_app(
        make_settings("redis://127.0.0.1:1/0"),
        lambda: RedisRepository.from_url("redis://127.0.0.1:1/0"),
        SteppingClock(),
    )
    with TestClient(app) as client:
        started = time.perf_counter()
        response = client.post("/internal/assessments", json=request_body(), headers=INTERNAL)
        elapsed = time.perf_counter() - started

    assert_error(response, 500, "INTERNAL_ERROR")
    assert elapsed < 5.0  # Policy's service->service timeout is 5 s (01 §3): fail before it does


def test_UWR_002_request_id_is_echoed_on_success_and_error_responses(client):
    cases = [
        ("GET", "/health", {}),
        ("GET", "/underwriting/assessments", ADMIN),
        ("GET", "/underwriting/assessments", ALICE),  # 403
        ("GET", "/underwriting/assessments", {}),  # 401
        ("GET", "/nope", ADMIN),  # 404
        ("POST", "/internal/assessments", INTERNAL),  # 422 (no body)
    ]
    for method, path, headers in cases:
        response = client.request(method, path, headers={**headers, "X-Request-Id": "trace-abc.123:x"})
        assert response.headers["x-request-id"] == "trace-abc.123:x", (method, path)


def test_UWR_002_request_id_is_generated_when_absent(client):
    first = client.get("/health").headers["x-request-id"]
    second = client.get("/health").headers["x-request-id"]

    assert uuid.UUID(first).version == 4
    assert first != second


@pytest.mark.parametrize("bad", ["has space", "x" * 129, "semi;colon", "new\tline"])
def test_UWR_002_unsafe_request_id_is_replaced_not_echoed(client, bad):
    response = client.get("/health", headers={"X-Request-Id": bad})

    assert response.headers["x-request-id"] != bad
    assert uuid.UUID(response.headers["x-request-id"]).version == 4


def test_UWR_002_request_id_is_logged_with_method_path_and_status(client, caplog):
    caplog.set_level(logging.INFO, logger="underwriting")

    client.post("/internal/assessments", json=request_body(), headers={**INTERNAL, "X-Request-Id": "log-me-1"})

    lines = [r.getMessage() for r in caplog.records if "log-me-1" in r.getMessage()]
    assert any(re.search(r"method=POST path=/internal/assessments status=201", line) for line in lines), lines


def test_UWR_002_malformed_json_is_400_bad_request(client):
    response = client.post(
        "/internal/assessments", content='{"product_type": ', headers={**INTERNAL, "Content-Type": "application/json"}
    )

    assert_error(response, 400, "BAD_REQUEST")


@pytest.mark.parametrize("content_type", ["text/plain", "application/x-www-form-urlencoded", None])
def test_UWR_002_non_json_content_type_is_400(client, content_type):
    headers = dict(INTERNAL)
    if content_type:
        headers["Content-Type"] = content_type
    response = client.post("/internal/assessments", content=b'{"a":1}', headers=headers)

    assert_error(response, 400, "BAD_REQUEST")


@pytest.mark.parametrize(
    "headers",
    [
        {},  # no identity at all
        {"X-User-Id": ADMIN_ID},  # no role
        {"X-User-Role": "ADMIN"},  # no id
        {"X-User-Id": "not-a-uuid", "X-User-Role": "ADMIN"},
        {"X-User-Id": "00000000-0000-4000-8000-0000000000A1", "X-User-Role": "ADMIN"},  # ids are lowercase
        {"X-User-Id": ADMIN_ID, "X-User-Role": "SYSTEM"},  # not a user role
        {"X-User-Id": ADMIN_ID, "X-User-Role": "admin"},  # case matters
    ],
)
def test_UWR_002_admin_routes_need_a_valid_gateway_identity(client, headers):
    assert_error(client.get("/underwriting/assessments", headers={**INTERNAL, **headers}), 401, "UNAUTHENTICATED")
    assert_error(
        client.get(f"/underwriting/assessments/{UNKNOWN_ID}", headers={**INTERNAL, **headers}), 401, "UNAUTHENTICATED"
    )
