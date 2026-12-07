"""POL-003 ... POL-019: one focused test per feature (02 §2, 03 §2, 04 §2)."""

import threading
from datetime import timedelta

from app.domain.policy_rules import coverage_decision
from app.domain.quote_rules import validate_quote_input
from app.repo.postgres import INIT_SQL, migration_statements
from tests.conftest import (
    ADMIN,
    ALICE,
    ALICE_ID,
    AUTO_Q,
    BOB,
    BOB_ID,
    DECLINE_Q,
    HEALTH_Q,
    HOME_Q,
    INTERNAL,
    activate,
    assert_error,
    make_active_policy,
    make_policy,
    make_quote,
)


def test_POL_003_bootstrap_sql_has_both_tables_and_check_constraints(client):
    sql = INIT_SQL.read_text(encoding="utf-8")
    statements = migration_statements(sql)

    assert len(statements) == 5 and all("IF NOT EXISTS" in s for s in statements)  # idempotent
    assert "CHECK ((decision = 'DECLINED') = (annual_premium_inr IS NULL))" in sql
    assert "CHECK (end_date IS NULL OR end_date = start_date + 364)" in sql
    assert "status IN ('QUOTED','DECLINED','CONVERTED')" in sql  # EXPIRED never stored
    assert client.app.state.bootstrapped is True  # applied at startup


def test_POL_004_quote_validation_is_local_and_returns_details(client):
    bad = {**AUTO_Q, "applicant_age": 17, "deductible_inr": 100_001, "risk_attributes": {"smoker": True, "bmi": 20.0}}

    error = assert_error(client.post("/quotes", json=bad, headers=ALICE), 422, "VALIDATION_ERROR")

    fields = {d["field"] for d in error["details"]}
    assert {"applicant_age", "deductible_inr", "risk_attributes.smoker", "risk_attributes.vehicle_age_years"} <= fields
    assert client.peers.underwriting.requests == []  # rejected before any Underwriting call
    assert validate_quote_input({**AUTO_Q, "annual_premium_inr": 1})[0]["field"] == "annual_premium_inr"
    assert validate_quote_input({**AUTO_Q, "coverage_amount_inr": 500_000.5})[0]["field"] == "coverage_amount_inr"
    assert validate_quote_input(HOME_Q) == [] and validate_quote_input(HEALTH_Q) == []


def test_POL_005_approved_quote_is_persisted_and_emits_quote_created(client):
    quote = make_quote(client)

    assert quote["status"] == "QUOTED" and quote["decision"] == "APPROVED"
    assert quote["risk_score"] == 33 and quote["risk_tier"] == "LOW" and quote["annual_premium_inr"] == 6_000
    assert quote["owner_user_id"] == ALICE_ID and quote["currency"] == "INR"
    assert quote["expires_at"] == "2026-12-02T10:00:00.123Z" and quote["created_at"] == "2026-12-01T10:00:00.123Z"
    assert client.get(f"/quotes/{quote['id']}", headers=ALICE).json() == quote
    [event] = client.peers.notify.of_type("QUOTE_CREATED")
    assert event["entity_type"] == "QUOTE" and event["entity_id"] == quote["id"] and event["actor_role"] == "CLIENT"


def test_POL_006_declined_quote_is_201_with_null_premium(client):
    quote = make_quote(client, payload=DECLINE_Q)

    assert quote["status"] == "DECLINED" and quote["decision"] == "DECLINED"
    assert quote["risk_score"] == 100 and quote["annual_premium_inr"] is None


def test_POL_007_underwriting_failures_are_relayed_or_mapped_and_nothing_persisted(client):
    uw = client.peers.underwriting
    for mode, status, code in [
        ("reject422", 422, "VALIDATION_ERROR"),
        ("down", 502, "UPSTREAM_UNAVAILABLE"),
        ("timeout", 504, "UPSTREAM_TIMEOUT"),
        ("error500", 502, "UPSTREAM_UNAVAILABLE"),
    ]:
        uw.mode = mode
        assert_error(client.post("/quotes", json=AUTO_Q, headers=ALICE), status, code)

    assert client.get("/quotes", headers=ADMIN).json()["total"] == 0
    assert client.peers.notify.events == []


def test_POL_008_admin_cannot_create_quotes_or_buy_policies(client):
    quote = make_quote(client)

    assert_error(client.post("/quotes", json=AUTO_Q, headers=ADMIN), 403, "FORBIDDEN")
    assert_error(client.post("/policies", json={"quote_id": quote["id"]}, headers=ADMIN), 403, "FORBIDDEN")


def test_POL_009_quote_reads_are_scoped_filtered_and_expire(client):
    q1 = make_quote(client)
    make_quote(client, payload=DECLINE_Q)
    make_quote(client, headers=BOB, payload=HOME_Q)

    assert client.get("/quotes", headers=ALICE).json()["total"] == 2
    assert client.get("/quotes", headers=ADMIN).json()["total"] == 3
    assert client.get("/quotes", params={"status": "DECLINED"}, headers=ALICE).json()["total"] == 1
    assert client.get("/quotes", params={"product_type": "HOME"}, headers=ADMIN).json()["total"] == 1
    assert_error(client.get(f"/quotes/{q1['id']}", headers=BOB), 404, "NOT_FOUND")

    client.clock.advance(timedelta(hours=24))
    assert client.get(f"/quotes/{q1['id']}", headers=ALICE).json()["status"] == "EXPIRED"
    assert client.get("/quotes", params={"status": "EXPIRED"}, headers=ALICE).json()["total"] == 1


def test_POL_010_buy_policy_creates_invoice_and_converts_quote(client):
    quote = make_quote(client)

    response = client.post("/policies", json={"quote_id": quote["id"]}, headers=ALICE)

    assert response.status_code == 201, response.text
    policy = response.json()
    invoice = client.peers.billing.invoice_for(policy["id"])
    assert policy["status"] == "PENDING_PAYMENT" and policy["invoice_id"] == invoice["id"]
    assert invoice["amount_inr"] == 6_000 and invoice["owner_user_id"] == ALICE_ID
    assert policy["start_date"] is None and policy["end_date"] is None and policy["quote_id"] == quote["id"]
    assert client.get(f"/quotes/{quote['id']}", headers=ALICE).json()["status"] == "CONVERTED"
    assert len(client.peers.notify.of_type("POLICY_CREATED")) == 1


def test_POL_011_buy_policy_errors_including_concurrent_double_buy(client):
    quote = make_quote(client)
    assert_error(client.post("/policies", json={"quote_id": quote["id"]}, headers=BOB), 404, "NOT_FOUND")

    client.peers.billing.delay_s = 0.2  # widen the race window
    results: list[int] = []
    threads = [
        threading.Thread(
            target=lambda: results.append(
                client.post("/policies", json={"quote_id": quote["id"]}, headers=ALICE).status_code
            )
        )
        for _ in range(2)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    client.peers.billing.delay_s = 0

    assert sorted(results) == [201, 409]
    assert len(client.peers.billing.invoices) == 1
    assert_error(client.post("/policies", json={"quote_id": quote["id"]}, headers=ALICE), 409, "QUOTE_ALREADY_USED")
    declined = make_quote(client, payload=DECLINE_Q)
    assert_error(client.post("/policies", json={"quote_id": declined["id"]}, headers=ALICE), 422, "QUOTE_DECLINED")
    stale = make_quote(client)
    client.clock.advance(timedelta(hours=24))
    assert_error(client.post("/policies", json={"quote_id": stale["id"]}, headers=ALICE), 422, "QUOTE_EXPIRED")


def test_POL_012_billing_failure_persists_nothing(client):
    quote = make_quote(client)
    for mode, status in [("down", 502), ("timeout", 504), ("error500", 502)]:
        client.peers.billing.create_mode = mode
        assert client.post("/policies", json={"quote_id": quote["id"]}, headers=ALICE).status_code == status

    assert client.get(f"/quotes/{quote['id']}", headers=ALICE).json()["status"] == "QUOTED"
    assert client.get("/policies", headers=ADMIN).json()["total"] == 0


def test_POL_013_policy_list_scoping_filters_and_pagination(client):
    make_policy(client)
    make_active_policy(client, payload=HEALTH_Q)
    make_active_policy(client, payload=HOME_Q, paid_at="2025-06-01T08:00:00.000Z")  # term ended -> EXPIRED
    make_policy(client, headers=BOB)

    def total(headers, **params):
        return client.get("/policies", params=params, headers=headers).json()["total"]

    assert total(ALICE) == 3 and total(ADMIN) == 4
    assert total(ALICE, owner_user_id=BOB_ID) == 3  # forced to self for CLIENT
    assert total(ADMIN, owner_user_id=BOB_ID) == 1
    assert total(ALICE, status="ACTIVE") == 1 and total(ALICE, status="EXPIRED") == 1
    assert total(ALICE, product_type="HOME") == 1
    page = client.get("/policies", params={"page": 2, "page_size": 2}, headers=ALICE).json()
    assert (page["page"], page["page_size"], page["total"], len(page["items"])) == (2, 2, 3, 1)


def test_POL_014_get_policy_has_display_number_and_hides_others(client):
    policy = make_policy(client)

    got = client.get(f"/policies/{policy['id']}", headers=ALICE).json()

    assert got["policy_number"] == "POL-" + policy["id"].replace("-", "")[:8].upper()
    assert client.get(f"/policies/{policy['id']}", headers=ADMIN).status_code == 200
    assert_error(client.get(f"/policies/{policy['id']}", headers=BOB), 404, "NOT_FOUND")
    assert_error(client.get("/policies/00000000-0000-4000-8000-00000000ffff", headers=ALICE), 404, "NOT_FOUND")


def test_POL_015_policy_stats_admin_only(client):
    make_policy(client)
    make_active_policy(client, payload=HEALTH_Q)

    stats = client.get("/policies/stats", headers=ADMIN).json()

    assert stats == {
        "total": 2,
        "by_status": {"PENDING_PAYMENT": 1, "ACTIVE": 1, "CANCELLED": 0, "EXPIRED": 0},
        "by_product": {"AUTO": 1, "HEALTH": 1, "HOME": 0},
        "active_premium_total_inr": 20_250,
    }
    assert_error(client.get("/policies/stats", headers=ALICE), 403, "FORBIDDEN")


def test_POL_016_cancel_pending_voids_invoice_and_active_skips_billing(client):
    pending = make_policy(client)
    response = client.post(f"/policies/{pending['id']}/cancel", json={"reason": "changed my mind"}, headers=ALICE)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "CANCELLED" and body["cancel_reason"] == "changed my mind" and body["cancelled_at"]
    assert client.peers.billing.invoice_for(pending["id"])["status"] == "VOID"

    active = make_active_policy(client, payload=HEALTH_Q)
    calls_before = len(client.peers.billing.requests)
    assert client.post(f"/policies/{active['id']}/cancel", headers=ADMIN).json()["status"] == "CANCELLED"
    assert len(client.peers.billing.requests) == calls_before  # ACTIVE cancels without Billing

    events = client.peers.notify.of_type("POLICY_CANCELLED")
    assert len(events) == 2 and events[0]["recipient_user_id"] == ALICE_ID and events[0]["notification"]


def test_POL_017_cancel_errors(client):
    paid_unsynced = make_policy(client)
    client.peers.billing.mark_paid(paid_unsynced["id"])
    assert_error(
        client.post(f"/policies/{paid_unsynced['id']}/cancel", json={}, headers=ALICE), 409, "INVOICE_ALREADY_PAID"
    )
    assert client.get(f"/policies/{paid_unsynced['id']}", headers=ALICE).json()["status"] == "PENDING_PAYMENT"

    assert_error(client.post(f"/policies/{paid_unsynced['id']}/cancel", json={}, headers=BOB), 404, "NOT_FOUND")

    cancelled = make_policy(client)
    client.post(f"/policies/{cancelled['id']}/cancel", json={}, headers=ALICE)
    assert_error(
        client.post(f"/policies/{cancelled['id']}/cancel", json={}, headers=ALICE), 409, "INVALID_STATE_TRANSITION"
    )

    expired = make_active_policy(client, paid_at="2025-01-01T00:00:00.000Z")
    assert expired["status"] == "EXPIRED"
    assert_error(
        client.post(f"/policies/{expired['id']}/cancel", json={}, headers=ALICE), 409, "INVALID_STATE_TRANSITION"
    )


def test_POL_018_activate_sets_term_is_idempotent_and_guards(client):
    policy = make_policy(client)
    assert_error(activate(client, policy, invoice_id="00000000-0000-4000-8000-00000000ffff"), 422, "VALIDATION_ERROR")

    first = activate(client, policy, paid_at="2026-12-01T23:30:00.000-02:00")  # UTC date 2026-12-02
    second = activate(client, policy, paid_at="2026-12-01T23:30:00.000-02:00")

    assert first.status_code == 200 and second.status_code == 200
    body = first.json()
    assert (body["status"], body["start_date"], body["end_date"]) == ("ACTIVE", "2026-12-02", "2027-12-01")
    assert second.json() == body
    [event] = client.peers.notify.of_type("POLICY_ACTIVATED")  # exactly once
    assert event["actor_role"] == "SYSTEM" and event["actor_user_id"] is None and event["recipient_user_id"] == ALICE_ID

    cancelled = make_policy(client)
    client.post(f"/policies/{cancelled['id']}/cancel", json={}, headers=ALICE)
    assert_error(activate(client, cancelled), 409, "INVALID_STATE_TRANSITION")
    missing = {**policy, "id": "00000000-0000-4000-8000-00000000ffff"}
    assert_error(activate(client, missing), 404, "NOT_FOUND")


def test_POL_019_coverage_check(client):
    pending = make_policy(client)
    active = make_active_policy(client, payload=HEALTH_Q)  # term 2026-12-01 .. 2027-11-30

    def cov(policy_id, incident_date):
        return client.get(
            f"/internal/policies/{policy_id}/coverage", params={"incident_date": incident_date}, headers=INTERNAL
        )

    assert cov(pending["id"], "2026-12-01").json()["reason"] == "POLICY_NOT_ACTIVE"
    ok = cov(active["id"], "2026-12-01").json()
    assert ok["covered"] is True and ok["reason"] is None and ok["coverage_amount_inr"] == 1_000_000
    assert cov(active["id"], "2026-11-30").json()["reason"] == "INCIDENT_OUTSIDE_COVERAGE_PERIOD"
    assert_error(cov("00000000-0000-4000-8000-00000000ffff", "2026-12-01"), 404, "NOT_FOUND")
    assert_error(cov(active["id"], "2026-13-45"), 422, "VALIDATION_ERROR")

    client.clock.advance(timedelta(days=400))  # policy now derived EXPIRED but still covers in-term incidents
    late = cov(active["id"], "2027-11-30").json()
    assert late["status"] == "EXPIRED" and late["covered"] is True
    from datetime import date

    assert coverage_decision("ACTIVE", date(2026, 12, 1), date(2027, 11, 30), date(2027, 12, 1)) == (
        False,
        "INCIDENT_OUTSIDE_COVERAGE_PERIOD",
    )
