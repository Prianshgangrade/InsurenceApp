"""POL-002: cross-cutting guard - X-Internal-Key (401), uniform error shape incl. FastAPI/Pydantic validation errors
-> 422 VALIDATION_ERROR with details, X-Request-Id echoed + forwarded to peers, content-type/JSON handling."""

import json
import logging
import re
import uuid

import pytest

from tests.conftest import ADMIN, ALICE, AUTO_Q, INTERNAL, INTERNAL_KEY, assert_error, make_policy

UNKNOWN_ID = str(uuid.uuid4())
PROTECTED_ROUTES = [
    ("POST", "/quotes"),
    ("GET", "/quotes"),
    ("GET", f"/quotes/{UNKNOWN_ID}"),
    ("POST", "/policies"),
    ("GET", "/policies"),
    ("GET", "/policies/stats"),
    ("GET", f"/policies/{UNKNOWN_ID}"),
    ("POST", f"/policies/{UNKNOWN_ID}/cancel"),
    ("GET", f"/internal/policies/{UNKNOWN_ID}/coverage?incident_date=2026-12-01"),
    ("POST", f"/internal/policies/{UNKNOWN_ID}/activate"),
    ("GET", "/no/such/route"),  # unknown paths must not reveal that they are unknown
]


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_POL_002_missing_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={"X-User-Id": ADMIN["X-User-Id"], "X-User-Role": "ADMIN"})

    assert_error(response, 401, "UNAUTHENTICATED")


@pytest.mark.parametrize(("method", "path"), PROTECTED_ROUTES)
def test_POL_002_wrong_internal_key_is_401_on_every_route(client, method, path):
    response = client.request(method, path, headers={**ALICE, "X-Internal-Key": INTERNAL_KEY + "x"})

    assert_error(response, 401, "UNAUTHENTICATED")


def test_POL_002_key_check_runs_before_everything_else(client):
    response = client.post("/quotes", content="{bad", headers={"Content-Type": "application/json"})

    assert_error(response, 401, "UNAUTHENTICATED")
    assert client.peers.all_requests == []


@pytest.mark.parametrize(
    "headers",
    [
        {},  # no identity at all
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1"},  # no role
        {"X-User-Role": "CLIENT"},  # no id
        {"X-User-Id": "not-a-uuid", "X-User-Role": "CLIENT"},
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1", "X-User-Role": "SYSTEM"},
        {"X-User-Id": "00000000-0000-4000-8000-0000000000a1", "X-User-Role": "client"},
    ],
)
def test_POL_002_public_routes_need_a_valid_gateway_identity(client, headers):
    assert_error(client.get("/policies", headers={**INTERNAL, **headers}), 401, "UNAUTHENTICATED")
    assert_error(client.post("/quotes", json=AUTO_Q, headers={**INTERNAL, **headers}), 401, "UNAUTHENTICATED")


def test_POL_002_unknown_route_and_wrong_method_are_uniform_404(client):
    assert_error(client.get("/no/such/route", headers=ADMIN), 404, "NOT_FOUND")
    assert_error(client.delete("/policies", headers=ADMIN), 404, "NOT_FOUND")
    assert_error(client.put(f"/quotes/{UNKNOWN_ID}", json={}, headers=ADMIN), 404, "NOT_FOUND")


def test_POL_002_query_validation_error_is_uniform_422_with_field_details(client):
    response = client.get("/policies", params={"page": 0, "page_size": 101, "status": "BOGUS"}, headers=ADMIN)

    error = assert_error(response, 422, "VALIDATION_ERROR")
    assert {"page", "page_size", "status"} <= {d["field"] for d in error["details"]}
    assert all(set(d) == {"field", "issue"} and d["issue"] for d in error["details"])
    assert "detail" not in response.json()  # FastAPI's default body never leaks


def test_POL_002_body_validation_error_is_uniform_422_with_field_details(client):
    error = assert_error(
        client.post("/policies", json={"quote_id": "nope", "x": 1}, headers=ALICE), 422, "VALIDATION_ERROR"
    )

    assert {"quote_id", "x"} <= {d["field"] for d in error["details"]}


def test_POL_002_path_id_validation_is_uniform_422(client):
    error = assert_error(client.get("/policies/not-a-uuid", headers=ADMIN), 422, "VALIDATION_ERROR")

    assert error["details"][0]["field"] == "policy_id"


def test_POL_002_malformed_json_is_400_bad_request(client):
    response = client.post(
        "/quotes", content='{"product_type": ', headers={**ALICE, "Content-Type": "application/json"}
    )

    assert_error(response, 400, "BAD_REQUEST")


@pytest.mark.parametrize("content_type", ["text/plain", "application/x-www-form-urlencoded", None])
def test_POL_002_non_json_content_type_is_400(client, content_type):
    headers = dict(ALICE)
    if content_type:
        headers["Content-Type"] = content_type
    response = client.post("/policies", content=b'{"quote_id": "x"}', headers=headers)

    assert_error(response, 400, "BAD_REQUEST")


def test_POL_002_nan_and_infinity_are_malformed_json(client):
    response = client.post(
        "/quotes", content=b'{"applicant_age": NaN}', headers={**ALICE, "Content-Type": "application/json"}
    )

    assert_error(response, 400, "BAD_REQUEST")


def test_POL_002_unhandled_error_is_uniform_500_without_stack_trace(client, monkeypatch, caplog):
    def boom(*_args, **_kwargs):
        raise RuntimeError("secret-internal-detail")

    monkeypatch.setattr(client.app.state.repo, "transaction", boom)
    caplog.set_level(logging.INFO, logger="policy")

    response = client.get("/policies", headers={**ALICE, "X-Request-Id": "req-500"})

    error = assert_error(response, 500, "INTERNAL_ERROR")
    assert "secret-internal-detail" not in response.text and "Traceback" not in response.text
    assert error["message"] == "Internal server error"
    assert response.headers["x-request-id"] == "req-500"
    assert any("req-500" in r.getMessage() and r.levelno >= logging.ERROR for r in caplog.records)


def test_POL_002_request_id_is_echoed_on_success_and_error_responses(client):
    for path, headers in (("/health", {}), ("/policies", ALICE), ("/policies", {}), ("/nope", ADMIN)):
        response = client.get(path, headers={**headers, "X-Request-Id": "trace-abc.123:x"})
        assert response.headers["x-request-id"] == "trace-abc.123:x", path


def test_POL_002_request_id_is_generated_when_absent(client):
    first = client.get("/health").headers["x-request-id"]
    second = client.get("/health").headers["x-request-id"]

    assert uuid.UUID(first).version == 4
    assert first != second


@pytest.mark.parametrize("bad", ["has space", "x" * 129, "semi;colon"])
def test_POL_002_unsafe_request_id_is_replaced_not_echoed(client, bad):
    response = client.get("/health", headers={"X-Request-Id": bad})

    assert response.headers["x-request-id"] != bad
    assert uuid.UUID(response.headers["x-request-id"]).version == 4


def test_POL_002_request_id_is_logged_with_method_path_and_status(client, caplog):
    caplog.set_level(logging.INFO, logger="policy")

    client.get("/policies", headers={**ALICE, "X-Request-Id": "log-me-1"})

    lines = [r.getMessage() for r in caplog.records if "log-me-1" in r.getMessage()]
    assert any(re.search(r"method=GET path=/policies status=200", line) for line in lines), lines


def _assert_internal_headers(request, request_id: str) -> None:
    assert request.headers["x-request-id"] == request_id
    assert request.headers["x-internal-key"] == INTERNAL_KEY
    # internal calls carry X-Internal-Key and X-Request-Id only (01 §3): no user identity is forwarded
    assert "x-user-id" not in request.headers and "x-user-role" not in request.headers


def test_POL_002_request_id_and_internal_key_are_forwarded_to_every_peer(client):
    peers = client.peers
    quote = client.post("/quotes", json=AUTO_Q, headers={**ALICE, "X-Request-Id": "fwd-1"}).json()
    policy = client.post("/policies", json={"quote_id": quote["id"]}, headers={**ALICE, "X-Request-Id": "fwd-2"}).json()
    client.post(f"/policies/{policy['id']}/cancel", json={}, headers={**ALICE, "X-Request-Id": "fwd-3"})

    _assert_internal_headers(peers.underwriting.requests[0], "fwd-1")
    _assert_internal_headers(peers.billing.requests[0], "fwd-2")  # create invoice
    _assert_internal_headers(peers.billing.requests[1], "fwd-3")  # void invoice
    by_type = {json.loads(r.content)["event_type"]: r for r in peers.notify.requests}
    _assert_internal_headers(by_type["QUOTE_CREATED"], "fwd-1")
    _assert_internal_headers(by_type["POLICY_CREATED"], "fwd-2")
    _assert_internal_headers(by_type["POLICY_CANCELLED"], "fwd-3")


def test_POL_002_generated_request_id_is_the_one_forwarded(client):
    response = client.post("/quotes", json=AUTO_Q, headers=ALICE)

    generated = response.headers["x-request-id"]
    assert client.peers.underwriting.requests[0].headers["x-request-id"] == generated


def test_POL_002_internal_routes_ignore_user_headers(client):
    policy = make_policy(client)
    junk = {**INTERNAL, "X-User-Id": "garbage", "X-User-Role": "NOBODY"}

    coverage = client.get(
        f"/internal/policies/{policy['id']}/coverage", params={"incident_date": "2026-12-01"}, headers=junk
    )
    activated = client.post(
        f"/internal/policies/{policy['id']}/activate",
        json={"invoice_id": policy["invoice_id"], "paid_at": "2026-12-01T10:30:00.000Z"},
        headers=junk,
    )

    assert coverage.status_code == 200
    assert activated.status_code == 200
