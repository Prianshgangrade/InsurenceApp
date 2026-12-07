"""UWR-012: GET /underwriting/assessments - newest first, filters decision/risk_tier/product_type, pagination over
the 1000 most recent, skips + ZREMs expired members; CLIENT -> 403.
UWR-013: GET /underwriting/assessments/{id} - 200, 404 NOT_FOUND when unknown or TTL-expired; CLIENT -> 403."""

import json
import time
import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.domain.assessment import build_assessment
from app.domain.timeutil import epoch_ms
from tests.conftest import (
    ADMIN,
    ALICE,
    AUTO_Q,
    DECLINE_Q,
    HEALTH_Q,
    HOME_Q,
    ROUND_Q,
    assert_error,
    assess,
    request_body,
)

PAGE_KEYS = {"items", "page", "page_size", "total"}
LIST = "/underwriting/assessments"


def _expire(store, assessment_id: str) -> None:
    """Make the key expire for real (1 ms TTL) instead of deleting it."""
    store.pexpire(f"uw:assessment:{assessment_id}", 1)
    deadline = time.monotonic() + 2
    while store.exists(f"uw:assessment:{assessment_id}") and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not store.exists(f"uw:assessment:{assessment_id}")


@pytest.fixture
def five(client):
    """AUTO(LOW) HEALTH(MEDIUM) HOME(MEDIUM) HEALTH(VERY_HIGH, DECLINED) HOME(LOW), created 1 s apart."""
    return [assess(client, q) for q in (AUTO_Q, HEALTH_Q, HOME_Q, DECLINE_Q, ROUND_Q)]


# ---- UWR-012 ---------------------------------------------------------------------------------------------------
def test_UWR_012_lists_newest_first_with_page_shape(client, five):
    response = client.get(LIST, headers=ADMIN)

    assert response.status_code == 200
    body = response.json()
    assert set(body) == PAGE_KEYS
    assert (body["page"], body["page_size"], body["total"]) == (1, 20, 5)
    assert [i["id"] for i in body["items"]] == [a["id"] for a in reversed(five)]
    assert body["items"][0] == five[-1]  # full Assessment objects


def test_UWR_012_empty_list(client):
    assert client.get(LIST, headers=ADMIN).json() == {"items": [], "page": 1, "page_size": 20, "total": 0}


@pytest.mark.parametrize(
    ("params", "expected_idx"),
    [
        ({"decision": "DECLINED"}, [3]),
        ({"decision": "APPROVED"}, [4, 2, 1, 0]),
        ({"risk_tier": "MEDIUM"}, [2, 1]),
        ({"risk_tier": "LOW"}, [4, 0]),
        ({"risk_tier": "HIGH"}, []),
        ({"risk_tier": "VERY_HIGH"}, [3]),
        ({"product_type": "HOME"}, [4, 2]),
        ({"product_type": "HEALTH"}, [3, 1]),
        ({"product_type": "HEALTH", "decision": "APPROVED"}, [1]),
        ({"product_type": "HOME", "risk_tier": "LOW", "decision": "APPROVED"}, [4]),
    ],
)
def test_UWR_012_filters(client, five, params, expected_idx):
    body = client.get(LIST, headers=ADMIN, params=params).json()

    assert [i["id"] for i in body["items"]] == [five[i]["id"] for i in expected_idx]
    assert body["total"] == len(expected_idx)


def test_UWR_012_pagination(client, five):
    ids = [a["id"] for a in reversed(five)]
    pages = [client.get(LIST, headers=ADMIN, params={"page": p, "page_size": 2}).json() for p in (1, 2, 3, 4)]

    assert [[i["id"] for i in p["items"]] for p in pages] == [ids[0:2], ids[2:4], ids[4:5], []]
    assert all(p["total"] == 5 and p["page_size"] == 2 for p in pages)
    assert [p["page"] for p in pages] == [1, 2, 3, 4]
    filtered = client.get(LIST, headers=ADMIN, params={"decision": "APPROVED", "page": 2, "page_size": 3}).json()
    assert [i["id"] for i in filtered["items"]] == [five[0]["id"]] and filtered["total"] == 4


@pytest.mark.parametrize(
    "params",
    [
        {"page": 0},
        {"page": "x"},
        {"page_size": 0},
        {"page_size": 101},
        {"decision": "MAYBE"},
        {"risk_tier": "low"},
        {"product_type": "BOAT"},
    ],
)
def test_UWR_012_invalid_query_is_422(client, params):
    assert_error(client.get(LIST, headers=ADMIN, params=params), 422, "VALIDATION_ERROR")


def test_UWR_012_page_size_100_is_allowed(client, five):
    assert client.get(LIST, headers=ADMIN, params={"page_size": 100}).json()["total"] == 5


def test_UWR_012_client_is_forbidden_even_with_bad_params(client, five):
    assert_error(client.get(LIST, headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.get(LIST, headers=ALICE, params={"page_size": 101}), 403, "FORBIDDEN")  # 403 before 422


def test_UWR_012_skips_and_zrems_expired_members(client, store, five):
    _expire(store, five[1]["id"])
    _expire(store, five[3]["id"])

    body = client.get(LIST, headers=ADMIN).json()

    assert [i["id"] for i in body["items"]] == [five[4]["id"], five[2]["id"], five[0]["id"]]
    assert body["total"] == 3
    assert store.zscore("uw:assessments:recent", five[1]["id"]) is None
    assert store.zscore("uw:assessments:recent", five[3]["id"]) is None
    assert store.zcard("uw:assessments:recent") == 3


def test_UWR_012_reads_at_most_the_1000_most_recent(client, store):
    start = datetime(2026, 11, 1, tzinfo=UTC)
    docs = []
    pipe = store.pipeline(transaction=False)
    for i in range(1003):
        now = start + timedelta(seconds=i)
        doc = build_assessment(request_body(AUTO_Q), assessment_id=str(uuid.uuid4()), now=now)
        docs.append(doc)
        pipe.set(f"uw:assessment:{doc['id']}", json.dumps(doc), ex=3600)
        pipe.zadd("uw:assessments:recent", {doc["id"]: epoch_ms(now)})  # seeded untrimmed on purpose
    pipe.execute()

    first = client.get(LIST, headers=ADMIN, params={"page_size": 100}).json()
    last = client.get(LIST, headers=ADMIN, params={"page": 10, "page_size": 100}).json()
    beyond = client.get(LIST, headers=ADMIN, params={"page": 11, "page_size": 100}).json()

    assert first["total"] == 1000
    assert [i["id"] for i in first["items"]] == [d["id"] for d in reversed(docs)][:100]
    assert last["items"][-1]["id"] == docs[3]["id"]  # the 3 oldest are outside the window
    assert beyond["items"] == []


# ---- UWR-013 ---------------------------------------------------------------------------------------------------
def test_UWR_013_get_returns_the_stored_assessment(client):
    made = assess(client, HEALTH_Q)

    response = client.get(f"{LIST}/{made['id']}", headers=ADMIN)

    assert response.status_code == 200
    assert response.json() == made


def test_UWR_013_unknown_id_is_404(client):
    assert_error(client.get(f"{LIST}/{uuid.uuid4()}", headers=ADMIN), 404, "NOT_FOUND")


def test_UWR_013_ttl_expired_is_404(client, store):
    made = assess(client, AUTO_Q)
    _expire(store, made["id"])

    assert_error(client.get(f"{LIST}/{made['id']}", headers=ADMIN), 404, "NOT_FOUND")


def test_UWR_013_still_readable_after_falling_out_of_the_recent_window(client, store):
    made = assess(client, AUTO_Q)
    store.zrem("uw:assessments:recent", made["id"])  # as if trimmed by 1000 newer inserts

    assert client.get(f"{LIST}/{made['id']}", headers=ADMIN).json() == made


def test_UWR_013_client_is_forbidden(client):
    made = assess(client, AUTO_Q)

    assert_error(client.get(f"{LIST}/{made['id']}", headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.get(f"{LIST}/{uuid.uuid4()}", headers=ALICE), 403, "FORBIDDEN")  # no existence leak


def test_UWR_013_malformed_id_is_422(client):
    assert_error(client.get(f"{LIST}/not-a-uuid", headers=ADMIN), 422, "VALIDATION_ERROR")
