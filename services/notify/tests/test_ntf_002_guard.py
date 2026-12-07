"""NTF-002: cross-cutting guard - X-Internal-Key (401), uniform error shape for 404/422/500, X-Request-Id
echoed + logged, content-type/JSON handling, caller identity."""

import logging
import re
import uuid

import pytest

from tests.conftest import ADMIN, ALICE, INTERNAL, INTERNAL_KEY, post_event

UNKNOWN_ID = str(uuid.uuid4())
PROTECTED_ROUTES = [
    ("GET", "/notifications"),
    ("POST", "/notifications/read-all"),
    ("POST", f"/notifications/{UNKNOWN_ID}/read"),
    ("GET", "/audit/events"),
    ("GET", f"/audit/events/{UNKNOWN_ID}"),
    ("POST", "/internal/events"),
    ("GET", "/no/such/route"),  # unknown paths must not reveal that they are unknown
    ("DELETE", "/audit/events/x"),
]


def assert_error(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert list(body) == ["error"], f"non-uniform error body: {body}"
    assert body["error"]["code"] == code
    assert isinstance(body["error"]["message"], str) and body["error"]["message"]
    return body["error"]


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_NTF_002_missing_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={"X-User-Id": ADMIN["X-User-Id"], "X-User-Role": "ADMIN"})

    assert_error(response, 401, "UNAUTHENTICATED")


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_NTF_002_wrong_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={**ADMIN, "X-Internal-Key": INTERNAL_KEY + "x"})

    assert_error(response, 401, "UNAUTHENTICATED")


def test_NTF_002_key_check_runs_before_everything_else(client):
    # malformed JSON AND no key: 401 must win (check order, 02 §0)
    response = client.post("/internal/events", content="{bad", headers={"Content-Type": "application/json"})

    assert_error(response, 401, "UNAUTHENTICATED")


def test_NTF_002_unknown_route_is_uniform_404(client):
    error = assert_error(client.get("/no/such/route", headers=ADMIN), 404, "NOT_FOUND")

    assert "details" not in error


def test_NTF_002_wrong_method_is_also_uniform_404_not_starlette_405(client):
    assert_error(client.delete("/notifications", headers=ADMIN), 404, "NOT_FOUND")
    assert_error(client.put(f"/audit/events/{UNKNOWN_ID}", json={}, headers=ADMIN), 404, "NOT_FOUND")


def test_NTF_002_validation_error_is_uniform_422_with_field_details(client):
    body = assert_error(client.post("/internal/events", json={}, headers=INTERNAL), 422, "VALIDATION_ERROR")

    assert body["details"], "VALIDATION_ERROR must carry details"
    assert all(set(d) == {"field", "issue"} for d in body["details"])
    assert {"event_type", "summary", "data"} <= {d["field"] for d in body["details"]}
    assert "detail" not in client.post("/internal/events", json={}, headers=INTERNAL).json()  # FastAPI default body


def test_NTF_002_details_appear_only_on_validation_errors(client):
    assert "details" not in assert_error(client.get("/notifications"), 401, "UNAUTHENTICATED")
    assert "details" not in assert_error(client.get("/nope", headers=ADMIN), 404, "NOT_FOUND")


def test_NTF_002_unhandled_error_is_uniform_500_without_stack_trace(client, monkeypatch, caplog):
    async def boom(_doc):
        raise RuntimeError("secret-internal-detail")

    monkeypatch.setattr(client.app.state.repo, "insert_audit_event", boom)
    caplog.set_level(logging.INFO, logger="notify")

    response = client.post(
        "/internal/events",
        json={
            "event_type": "CLAIM_SUBMITTED",
            "actor_user_id": None,
            "actor_role": "SYSTEM",
            "entity_type": "CLAIM",
            "entity_id": None,
            "summary": "x",
            "data": {},
        },
        headers={**INTERNAL, "X-Request-Id": "req-500"},
    )

    error = assert_error(response, 500, "INTERNAL_ERROR")
    assert "secret-internal-detail" not in response.text and "Traceback" not in response.text
    assert error["message"] == "Internal server error"
    assert response.headers["x-request-id"] == "req-500"
    assert any("req-500" in r.getMessage() and r.levelno >= logging.ERROR for r in caplog.records)  # logged server-side


def test_NTF_002_request_id_is_echoed_on_success_and_error_responses(client):
    for path, headers in (("/health", {}), ("/notifications", ALICE), ("/notifications", {}), ("/nope", ADMIN)):
        response = client.get(path, headers={**headers, "X-Request-Id": "trace-abc.123:x"})
        assert response.headers["x-request-id"] == "trace-abc.123:x", path


def test_NTF_002_request_id_is_generated_when_absent(client):
    first = client.get("/health").headers["x-request-id"]
    second = client.get("/health").headers["x-request-id"]

    assert uuid.UUID(first).version == 4
    assert first != second


@pytest.mark.parametrize("bad", ["has space", "x" * 129, "semi;colon", "new\tline"])
def test_NTF_002_unsafe_request_id_is_replaced_not_echoed(client, bad):
    response = client.get("/health", headers={"X-Request-Id": bad})

    assert response.headers["x-request-id"] != bad
    assert uuid.UUID(response.headers["x-request-id"]).version == 4


def test_NTF_002_request_id_is_logged_with_method_path_and_status(client, caplog):
    caplog.set_level(logging.INFO, logger="notify")

    client.get("/notifications", headers={**ALICE, "X-Request-Id": "log-me-1"})

    lines = [r.getMessage() for r in caplog.records if "log-me-1" in r.getMessage()]
    assert any(re.search(r"method=GET path=/notifications status=200", line) for line in lines), lines


def test_NTF_002_request_id_is_stored_on_the_audit_event(client):
    ack = post_event(client, headers={**INTERNAL, "X-Request-Id": "audit-trace-9"})

    stored = client.get(f"/audit/events/{ack['audit_event_id']}", headers=ADMIN).json()

    assert stored["request_id"] == "audit-trace-9"


def test_NTF_002_malformed_json_is_400_bad_request(client):
    response = client.post(
        "/internal/events", content='{"event_type": ', headers={**INTERNAL, "Content-Type": "application/json"}
    )

    assert_error(response, 400, "BAD_REQUEST")


@pytest.mark.parametrize("content_type", ["text/plain", "application/x-www-form-urlencoded", None])
def test_NTF_002_non_json_content_type_is_400(client, content_type):
    headers = dict(INTERNAL)
    if content_type:
        headers["Content-Type"] = content_type
    response = client.post("/internal/events", content=b'{"a":1}', headers=headers)

    assert_error(response, 400, "BAD_REQUEST")


def test_NTF_002_bodyless_post_needs_no_content_type(client):
    assert client.post("/notifications/read-all", headers=ALICE).status_code == 200


@pytest.mark.parametrize(
    "headers",
    [
        {},  # no identity at all
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1"},  # no role
        {"X-User-Role": "CLIENT"},  # no id
        {"X-User-Id": "not-a-uuid", "X-User-Role": "CLIENT"},
        {"X-User-Id": "00000000-0000-4000-8000-0000000000A1", "X-User-Role": "CLIENT"},  # uppercase uuid
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1", "X-User-Role": "SYSTEM"},  # not a user role
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1", "X-User-Role": "admin"},  # case matters
    ],
)
def test_NTF_002_user_routes_need_a_valid_gateway_identity(client, headers):
    assert_error(client.get("/notifications", headers={**INTERNAL, **headers}), 401, "UNAUTHENTICATED")
