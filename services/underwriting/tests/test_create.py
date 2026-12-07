"""UWR-010: POST /internal/assessments -> 201 Assessment (fixed factor order incl. 0-point factors, input echo,
premium_breakdown); stored at uw:assessment:{id} (TTL 7 d) and in uw:assessments:recent (trimmed to 1000).
UWR-011: DECLINED assessment - premium and breakdown null, still stored."""

import json
import re
import uuid
from datetime import UTC, datetime, timedelta

from app.domain.assessment import build_assessment
from app.domain.timeutil import epoch_ms
from tests.conftest import (
    ADMIN,
    ALICE_ID,
    AUTO_Q,
    BOB_ID,
    DECLINE_Q,
    HEALTH_Q,
    HOME_Q,
    INTERNAL,
    PRODUCT_FACTOR_CODES,
    assess,
    request_body,
)

ASSESSMENT_KEYS = {
    "id",
    "requested_by_user_id",
    "input",
    "risk_score",
    "risk_tier",
    "decision",
    "factors",
    "annual_premium_inr",
    "premium_breakdown",
    "created_at",
}
UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
WEEK = 7 * 24 * 3600


def test_UWR_010_returns_201_with_the_exact_assessment_shape(client):
    response = client.post("/internal/assessments", json=request_body(AUTO_Q), headers=INTERNAL)

    assert response.status_code == 201
    body = response.json()
    assert set(body) == ASSESSMENT_KEYS
    assert UUID4.match(body["id"])
    assert body["requested_by_user_id"] == ALICE_ID
    assert body["input"] == AUTO_Q  # echo of QuoteInput, without requested_by_user_id
    assert body["risk_score"] == 33 and body["risk_tier"] == "LOW" and body["decision"] == "APPROVED"
    assert body["factors"] == [
        {"code": "BASE", "points": 20},
        {"code": "AGE", "points": 5},
        {"code": "PRIOR_CLAIMS", "points": 0},  # 0-point factors are included
        {"code": "VEHICLE_AGE", "points": 3},
        {"code": "ANNUAL_MILEAGE", "points": 5},
    ]
    assert body["annual_premium_inr"] == 6_000
    assert body["premium_breakdown"] == {
        "base_rate_bps": 120,
        "tier_multiplier_bps": 10_000,
        "deductible_factor_bps": 10_000,
    }
    assert list(body["premium_breakdown"]) == ["base_rate_bps", "tier_multiplier_bps", "deductible_factor_bps"]
    assert body["created_at"] == "2026-12-01T10:00:00.123Z"


def test_UWR_010_factor_order_is_fixed_per_product(client):
    for quote in (AUTO_Q, HEALTH_Q, HOME_Q, DECLINE_Q):
        body = assess(client, quote)
        codes = [f["code"] for f in body["factors"]]
        assert codes == ["BASE", "AGE", "PRIOR_CLAIMS", *PRODUCT_FACTOR_CODES[quote["product_type"]]]
        assert sum(f["points"] for f in body["factors"]) == body["risk_score"]


def test_UWR_010_input_echo_preserves_values_and_types(client):
    body = assess(client, HEALTH_Q)

    assert body["input"] == HEALTH_Q
    assert body["input"]["risk_attributes"]["bmi"] == 31.0
    assert body["input"]["risk_attributes"]["smoker"] is True


def test_UWR_010_is_stored_at_its_key_with_a_7_day_ttl(client, store):
    body = assess(client, HOME_Q)

    key = f"uw:assessment:{body['id']}"
    assert json.loads(store.get(key)) == body  # exactly the returned Assessment
    assert WEEK - 5 <= store.ttl(key) <= WEEK


def test_UWR_010_is_indexed_in_the_recent_zset_by_created_at_epoch_ms(client, store):
    first = assess(client, AUTO_Q)
    second = assess(client, HOME_Q)

    created = datetime(2026, 12, 1, 10, 0, 0, 123000, tzinfo=UTC)
    assert store.zscore("uw:assessments:recent", first["id"]) == epoch_ms(created)
    assert store.zscore("uw:assessments:recent", second["id"]) == epoch_ms(created + timedelta(seconds=1))
    assert store.zrevrange("uw:assessments:recent", 0, -1) == [second["id"], first["id"]]
    assert store.ttl("uw:assessments:recent") == -1  # the index itself has no TTL
    assert sorted(store.keys("uw:*")) == sorted(
        ["uw:assessments:recent", f"uw:assessment:{first['id']}", f"uw:assessment:{second['id']}"]
    )


def test_UWR_010_recent_zset_is_trimmed_to_the_newest_1000_on_insert(client, store):
    old = datetime(2026, 1, 1, tzinfo=UTC)
    seeded = [str(uuid.uuid4()) for _ in range(1005)]
    pipe = store.pipeline(transaction=False)
    for i, sid in enumerate(seeded):
        pipe.zadd("uw:assessments:recent", {sid: epoch_ms(old + timedelta(seconds=i))})
    pipe.execute()

    newest = assess(client, AUTO_Q)

    members = store.zrevrange("uw:assessments:recent", 0, -1)
    assert len(members) == 1000
    assert members[0] == newest["id"]
    assert members[1:] == list(reversed(seeded))[:999]  # the 6 oldest were dropped
    assert not set(seeded[:6]) & set(members)


def test_UWR_010_scoring_is_deterministic(client):
    a = assess(client, HOME_Q)
    b = assess(client, HOME_Q)

    def stable(doc):
        return {k: v for k, v in doc.items() if k not in ("id", "created_at")}

    assert a["id"] != b["id"]
    assert stable(a) == stable(b)


def test_UWR_010_requested_by_user_id_comes_from_the_body(client):
    assert assess(client, AUTO_Q, requested_by_user_id=BOB_ID)["requested_by_user_id"] == BOB_ID


def test_UWR_010_build_assessment_is_pure():
    request = request_body(AUTO_Q)
    now = datetime(2026, 12, 1, 10, 15, 30, 123000, tzinfo=UTC)
    doc = build_assessment(request, assessment_id="00000000-0000-4000-8000-00000000abcd", now=now)

    assert doc == build_assessment(request, assessment_id="00000000-0000-4000-8000-00000000abcd", now=now)
    assert doc["created_at"] == "2026-12-01T10:15:30.123Z"
    assert "requested_by_user_id" not in doc["input"]
    assert request == request_body(AUTO_Q)  # input not mutated


# ---- UWR-011 ---------------------------------------------------------------------------------------------------
def test_UWR_011_declined_assessment_has_null_premium_and_breakdown(client):
    body = assess(client, DECLINE_Q)

    assert set(body) == {
        "id",
        "requested_by_user_id",
        "input",
        "risk_score",
        "risk_tier",
        "decision",
        "factors",
        "annual_premium_inr",
        "premium_breakdown",
        "created_at",
    }
    assert body["risk_score"] == 100
    assert body["risk_tier"] == "VERY_HIGH"
    assert body["decision"] == "DECLINED"
    assert body["annual_premium_inr"] is None
    assert body["premium_breakdown"] is None
    assert body["factors"] == [
        {"code": "BASE", "points": 20},
        {"code": "AGE", "points": 15},
        {"code": "PRIOR_CLAIMS", "points": 30},
        {"code": "SMOKER", "points": 20},
        {"code": "BMI", "points": 15},
    ]


def test_UWR_011_declined_is_still_a_201_and_still_stored(client, store):
    response = client.post("/internal/assessments", json=request_body(DECLINE_Q), headers=INTERNAL)
    assert response.status_code == 201
    body = response.json()

    stored = json.loads(store.get(f"uw:assessment:{body['id']}"))
    assert stored == body
    assert stored["annual_premium_inr"] is None and stored["premium_breakdown"] is None
    assert store.zscore("uw:assessments:recent", body["id"]) is not None
    assert WEEK - 5 <= store.ttl(f"uw:assessment:{body['id']}") <= WEEK
    assert client.get(f"/underwriting/assessments/{body['id']}", headers=ADMIN).json() == body
