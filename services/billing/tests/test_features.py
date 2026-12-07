"""One focused test per feature BIL-001..BIL-018 (acceptance criteria in harness/features.json)."""

import random
import threading
import uuid

import pytest
from sqlalchemy import text

from app.domain.ledger import balance_violations
from tests.conftest import (
    ADMIN,
    ALICE,
    ALICE_ID,
    BOB,
    BOB_ID,
    DECLINED_CARD,
    INTERNAL,
    LIVE_URL,
    assert_error,
)

DEFAULT_PG = "postgresql+psycopg://billing_svc:billing_pw@localhost:5433/billing_db"


def test_BIL_001_health_up_and_down(env):
    r = env.client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["service"] == "billing" and body["status"] == "UP" and body["checks"] == {"postgres": "UP"}
    env.repo.ping = lambda: False  # type: ignore[method-assign]
    down = env.client.get("/health")
    assert down.status_code == 503 and down.json()["checks"] == {"postgres": "DOWN"}


def test_BIL_002_guard_error_shape_and_request_id(env):
    assert_error(env.client.get("/billing/invoices", headers={"X-User-Id": ALICE_ID, "X-User-Role": "CLIENT"}), 401,
                 "UNAUTHENTICATED")  # fmt: skip
    assert_error(env.client.get("/no/such/route", headers=ADMIN), 404, "NOT_FOUND")
    err = assert_error(env.client.post("/internal/invoices", json={"x": 1}, headers=INTERNAL), 422, "VALIDATION_ERROR")
    assert err["details"]
    env.repo.transaction = lambda: (_ for _ in ()).throw(RuntimeError("boom"))  # type: ignore[method-assign]
    assert_error(env.client.get("/billing/invoices", headers=ADMIN), 500, "INTERNAL_ERROR")


def test_BIL_002_request_id_echoed_and_forwarded(env):
    inv = env.seed_invoice()
    r = env.pay(inv["id"], headers={**ALICE, "X-Request-Id": "req-123"})
    assert r.status_code == 200 and r.headers["x-request-id"] == "req-123"
    headers = env.peers.policy.calls[-1]["headers"]
    assert headers["x-request-id"] == "req-123" and "x-user-id" not in headers


def test_BIL_003_bootstrap_idempotent_and_ledger_immutable():
    from app.repo.sql import SqlRepository

    repo = SqlRepository.from_url(LIVE_URL or DEFAULT_PG)
    if not repo.ping():
        pytest.skip("PostgreSQL not reachable")
    try:
        repo.bootstrap()
        assert repo.bootstrap() is False  # already complete -> nothing applied
        # Everything below runs in ONE transaction that is always rolled back: this test may be pointed at the live
        # development database (DEFAULT_PG), so it must never leave a row behind or empty a table.
        with repo.engine.connect() as conn:
            tx = conn.begin()
            try:
                assert repo.schema_complete(conn)
                conn.execute(
                    text(
                        "INSERT INTO ledger_entries (id, txn_id, account, direction, amount_inr, ref_type, ref_id)"
                        " VALUES (:i, :t, 'CASH', 'DEBIT', 1, 'INVOICE', :r)"
                    ),
                    {"i": str(uuid.uuid4()), "t": str(uuid.uuid4()), "r": str(uuid.uuid4())},
                )
                for stmt in ("UPDATE ledger_entries SET amount_inr = 2", "DELETE FROM ledger_entries"):
                    with pytest.raises(Exception, match="append-only"), conn.begin_nested():
                        conn.execute(text(stmt))
            finally:
                tx.rollback()
    finally:
        repo.close()


def test_BIL_004_create_invoice_idempotent_validated_and_emits(env):
    inv = env.seed_invoice(amount=6_000)
    assert inv["status"] == "OPEN" and inv["amount_inr"] == 6_000 and inv["due_date"] == "2026-12-15"
    again = env.client.post("/internal/invoices", json={"policy_id": inv["policy_id"], "owner_user_id": ALICE_ID,
                                                         "amount_inr": 6_000}, headers=INTERNAL)  # fmt: skip
    assert again.status_code == 200 and again.json()["id"] == inv["id"]
    for amount in (0, 100.5):
        bad = {"policy_id": str(uuid.uuid4()), "owner_user_id": ALICE_ID, "amount_inr": amount}
        assert_error(env.client.post("/internal/invoices", json=bad, headers=INTERNAL), 422, "VALIDATION_ERROR")
    assert env.peers.notify.types() == ["INVOICE_CREATED"]


def test_BIL_005_void_rules(env):
    inv = env.seed_invoice()
    void = lambda pid: env.client.post("/internal/invoices/void", json={"policy_id": pid}, headers=INTERNAL)  # noqa: E731
    assert void(inv["policy_id"]).json()["status"] == "VOID"
    assert void(inv["policy_id"]).status_code == 200
    assert_error(void(str(uuid.uuid4())), 404, "NOT_FOUND")
    paid = env.seed_invoice()
    assert env.pay(paid["id"]).status_code == 200
    assert_error(void(paid["policy_id"]), 409, "INVOICE_ALREADY_PAID")


def test_BIL_006_invoice_reads_own_all_filters_pagination(env):
    a1, a2, b1 = env.seed_invoice(), env.seed_invoice(), env.seed_invoice(owner=BOB_ID)
    mine = env.client.get("/billing/invoices", headers=ALICE).json()
    assert mine["total"] == 2 and {i["id"] for i in mine["items"]} == {a1["id"], a2["id"]}
    page = env.client.get("/billing/invoices", params={"page_size": 1, "page": 2}, headers=ADMIN).json()
    assert (page["total"], page["page"], page["page_size"], len(page["items"])) == (3, 2, 1, 1)
    flt = env.client.get("/billing/invoices", params={"policy_id": b1["policy_id"], "status": "OPEN"}, headers=ADMIN)
    assert [i["id"] for i in flt.json()["items"]] == [b1["id"]]
    assert_error(env.client.get(f"/billing/invoices/{b1['id']}", headers=ALICE), 404, "NOT_FOUND")
    got = env.client.get(f"/billing/invoices/{a1['id']}", headers=ALICE).json()
    assert got["invoice_number"] == "INV-" + a1["id"][:8].upper()


def test_BIL_007_pay_success(env):
    inv = env.seed_invoice()
    r = env.pay(inv["id"])
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["invoice"]["status"] == "PAID" and body["invoice"]["policy_synced"] is True
    assert body["payment"]["status"] == "SUCCEEDED" and body["payment"]["amount_inr"] == 6_000
    rows = env.ledger(inv["id"])
    assert {(e["direction"], e["account"]) for e in rows} == {("DEBIT", "CASH"), ("CREDIT", "PREMIUM_REVENUE")}
    assert len({e["txn_id"] for e in rows}) == 1
    assert env.peers.policy.policies[inv["policy_id"]]["status"] == "ACTIVE"
    assert env.peers.notify.types()[-1] == "PAYMENT_SUCCEEDED"


def test_BIL_008_pay_declined(env):
    inv = env.seed_invoice()
    assert_error(env.pay(inv["id"], body=DECLINED_CARD), 402, "PAYMENT_DECLINED")
    [payment] = env.payments(inv["id"])
    assert (payment["status"], payment["failure_code"], payment["token_last4"]) == ("FAILED", "CARD_DECLINED", "ined")
    assert env.invoice_row(inv["id"])["status"] == "OPEN" and env.ledger(inv["id"]) == []
    event = env.peers.notify.events[-1]
    assert event["event_type"] == "PAYMENT_FAILED" and event["recipient_user_id"] == ALICE_ID and event["notification"]


def test_BIL_009_pay_guards(env):
    inv = env.seed_invoice()
    bad = {"payment_method": {"type": "CARD", "token": "bad token!"}}
    assert_error(env.pay(inv["id"], body=bad), 422, "VALIDATION_ERROR")
    assert_error(env.pay(inv["id"], headers=ADMIN), 403, "FORBIDDEN")
    assert_error(env.pay(inv["id"], headers=BOB), 404, "NOT_FOUND")
    assert env.pay(inv["id"]).status_code == 200
    assert_error(env.pay(inv["id"]), 409, "INVOICE_ALREADY_PAID")
    voided = env.seed_invoice()
    env.client.post("/internal/invoices/void", json={"policy_id": voided["policy_id"]}, headers=INTERNAL)
    assert_error(env.pay(voided["id"]), 409, "INVOICE_NOT_PAYABLE")


@pytest.mark.parametrize(("mode", "status", "code"), [("down", 502, "UPSTREAM_UNAVAILABLE"),
                                                     ("timeout", 504, "UPSTREAM_TIMEOUT")])  # fmt: skip
def test_BIL_010_pay_commit_then_sync(env, mode, status, code):
    inv = env.seed_invoice()
    env.peers.policy.mode = mode
    assert_error(env.pay(inv["id"]), status, code)
    row = env.invoice_row(inv["id"])
    assert row["status"] == "PAID" and row["policy_synced"] is False and len(env.ledger(inv["id"])) == 2
    first = env.payments(inv["id"])
    env.peers.policy.mode = "ok"
    retry = env.pay(inv["id"])
    assert retry.status_code == 200 and retry.json()["payment"]["id"] == first[0]["id"]
    assert retry.json()["invoice"]["policy_synced"] is True
    assert len(env.payments(inv["id"])) == 1 and len(env.ledger(inv["id"])) == 2
    assert env.peers.notify.types().count("PAYMENT_SUCCEEDED") == 1


def test_BIL_011_concurrent_pays_charge_once(env):
    inv = env.seed_invoice()
    env.peers.policy.delay_s = 0.05
    barrier, results = threading.Barrier(4), []

    def worker():
        barrier.wait()
        results.append(env.pay(inv["id"]).status_code)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert set(results) <= {200, 409} and 200 in results
    assert [p["status"] for p in env.payments(inv["id"])] == ["SUCCEEDED"]
    assert len(env.ledger(inv["id"])) == 2


def test_BIL_012_create_payout_idempotent_validated_and_emits(env):
    po = env.seed_payout(amount=140_000)
    assert po["status"] == "PENDING" and po["claim_synced"] is False and po["paid_at"] is None
    again = env.client.post("/internal/payouts", json={"claim_id": po["claim_id"], "policy_id": po["policy_id"],
                                                        "owner_user_id": ALICE_ID, "amount_inr": 140_000},
                            headers=INTERNAL)  # fmt: skip
    assert again.status_code == 200 and again.json()["id"] == po["id"]
    bad = {"claim_id": str(uuid.uuid4()), "policy_id": po["policy_id"], "owner_user_id": ALICE_ID, "amount_inr": 0}
    assert_error(env.client.post("/internal/payouts", json=bad, headers=INTERNAL), 422, "VALIDATION_ERROR")
    assert env.peers.notify.types() == ["PAYOUT_CREATED"]


def test_BIL_013_payout_reads_own_all_filters_pagination(env):
    a, b = env.seed_payout(), env.seed_payout(owner=BOB_ID)
    mine = env.client.get("/billing/payouts", headers=ALICE).json()
    assert [p["id"] for p in mine["items"]] == [a["id"]] and mine["total"] == 1
    allp = env.client.get("/billing/payouts", params={"page_size": 1}, headers=ADMIN).json()
    assert allp["total"] == 2 and len(allp["items"]) == 1
    flt = env.client.get("/billing/payouts", params={"claim_id": b["claim_id"], "status": "PENDING"}, headers=ADMIN)
    assert [p["id"] for p in flt.json()["items"]] == [b["id"]]
    assert_error(env.client.get(f"/billing/payouts/{b['id']}", headers=ALICE), 404, "NOT_FOUND")
    assert env.client.get(f"/billing/payouts/{a['id']}", headers=ALICE).json()["payout_number"] == (
        "PAY-" + a["id"][:8].upper()
    )


def test_BIL_014_disburse_success(env):
    po = env.seed_payout()
    r = env.disburse(po["id"])
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "PAID" and r.json()["claim_synced"] is True and r.json()["paid_at"]
    rows = env.ledger(po["id"])
    assert {(e["direction"], e["account"]) for e in rows} == {("DEBIT", "CLAIMS_EXPENSE"), ("CREDIT", "CASH")}
    assert env.peers.claims.claims[po["claim_id"]]["status"] == "PAID"
    assert env.peers.notify.types()[-1] == "PAYOUT_DISBURSED"


def test_BIL_015_disburse_errors_and_resync(env):
    assert_error(env.disburse(str(uuid.uuid4())), 404, "NOT_FOUND")
    po = env.seed_payout()
    assert_error(env.disburse(po["id"], headers=ALICE), 403, "FORBIDDEN")
    env.peers.claims.mode = "down"
    assert_error(env.disburse(po["id"]), 502, "UPSTREAM_UNAVAILABLE")
    row = env.payout_row(po["id"])
    assert row["status"] == "PAID" and row["claim_synced"] is False and len(env.ledger(po["id"])) == 2
    env.peers.claims.mode = "ok"
    assert env.disburse(po["id"]).json()["claim_synced"] is True
    assert len(env.ledger(po["id"])) == 2
    assert_error(env.disburse(po["id"]), 409, "PAYOUT_ALREADY_DISBURSED")


def test_BIL_016_ledger_filters_order_and_rbac(env):
    inv, po = env.seed_invoice(), env.seed_payout()
    env.pay(inv["id"])
    env.disburse(po["id"])
    led = env.client.get("/billing/ledger", headers=ADMIN).json()
    seqs = [e["seq"] for e in led["items"]]
    assert led["total"] == 4 and seqs == sorted(seqs, reverse=True)
    cash = env.client.get("/billing/ledger", params={"account": "CASH"}, headers=ADMIN).json()
    assert cash["total"] == 2 and {e["account"] for e in cash["items"]} == {"CASH"}
    ref = env.client.get("/billing/ledger", params={"ref_type": "PAYOUT", "ref_id": po["id"], "page_size": 1},
                         headers=ADMIN).json()  # fmt: skip
    assert ref["total"] == 2 and len(ref["items"]) == 1
    assert_error(env.client.get("/billing/ledger", headers=ALICE), 403, "FORBIDDEN")


def test_BIL_017_summary(env):
    paid, open_ = env.seed_invoice(amount=6_000), env.seed_invoice(amount=20_250)
    env.pay(paid["id"])
    disbursed, pending = env.seed_payout(amount=140_000), env.seed_payout(amount=5_000)
    env.disburse(disbursed["id"])
    s = env.client.get("/billing/summary", headers=ADMIN).json()
    assert s == {"premiums_collected_inr": 6_000, "claims_paid_inr": 140_000, "pending_payouts_inr": 5_000,
                 "open_invoices_inr": 20_250, "net_position_inr": -134_000}  # fmt: skip
    assert open_ and pending
    assert_error(env.client.get("/billing/summary", headers=ALICE), 403, "FORBIDDEN")


def test_BIL_018_ledger_balances_after_mixed_sequences(env):
    rng = random.Random(18)
    paid_events = 0
    for _ in range(12):
        if rng.random() < 0.5:
            inv = env.seed_invoice(amount=rng.randint(1, 50_000))
            env.peers.policy.mode = rng.choice(["ok", "ok", "down"])
            r = env.pay(inv["id"], body=DECLINED_CARD if rng.random() < 0.25 else None)
            paid_events += r.status_code in (200, 502)
        else:
            po = env.seed_payout(amount=rng.randint(1, 200_000))
            env.peers.claims.mode = rng.choice(["ok", "ok", "timeout"])
            paid_events += env.disburse(po["id"]).status_code in (200, 504)
    items = env.client.get("/billing/ledger", params={"page_size": 100}, headers=ADMIN).json()["items"]
    assert len(items) == 2 * paid_events
    assert balance_violations(items) == []
