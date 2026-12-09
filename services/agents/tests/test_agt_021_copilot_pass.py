"""AGT-021: the copilot in the admin pass (02 §11.2, 04 §10.11): it approves through Claims' internal route (U) only
when everything is clear, stores one final decision per claim, leaves the rest for the ADMIN with reasons, waits
(stores nothing) on missing information or a peer failure, can be switched off, and is visible to ADMINs."""

from app.domain.copilot import approval_note
from tests.conftest import ADMIN, ALICE_ID, Env, assessment, claim, policy

POL_H = "a3a3a3a3-0000-4000-8000-000000000003"
CLM_S = "c3c3c3c3-0000-4000-8000-000000000003"
SNAP = {"product_type": "HEALTH", "coverage_amount_inr": 300_000, "deductible_inr": 0}


def small_claim(env: Env, amount: int = 4_000, ready: bool = True) -> None:
    env.world.policies[POL_H] = policy(POL_H, ALICE_ID, product_type="HEALTH", coverage_amount_inr=300_000,
                                       deductible_inr=0, start_date="2026-01-01", end_date="2026-12-31")  # fmt: skip
    env.world.claims[CLM_S] = claim(
        CLM_S, ALICE_ID, POL_H, status="SUBMITTED", claim_type="MEDICAL", incident_date="2026-12-10",
        claimed_amount_inr=amount, policy_snapshot=SNAP, created_at="2026-12-12T09:00:00.000Z",
        status_history=[{"status": "SUBMITTED", "changed_at": "2026-12-12T09:00:00.000Z",
                         "changed_by_user_id": ALICE_ID, "note": None}],
    )  # fmt: skip
    if ready:
        env.world.assessments[CLM_S] = assessment(CLM_S, policy_id=POL_H)


def run(env: Env) -> dict:
    response = env.client.post("/agents/copilot/run", headers=ADMIN)
    assert response.status_code == 200
    return response.json()


def decisions(env: Env, query: str = "") -> list[dict]:
    return env.client.get(f"/agents/copilot/decisions{query}", headers=ADMIN).json()["items"]


def test_AGT_021_a_small_clear_claim_is_auto_approved_once(env: Env):
    small_claim(env)
    stats = run(env)
    assert (stats["evaluated"], stats["auto_approved"]) == (1, 1)
    assert env.world.approvals == [(CLM_S, {"approved_amount_inr": 4_000,
                                            "note": approval_note("HEALTH", 4_000, 25_000)})]  # fmt: skip
    (d,) = decisions(env)
    assert d == {"claim_id": CLM_S, "claim_number": "CLM-C3C3C3C3", "owner_user_id": ALICE_ID,
                 "product_type": "HEALTH", "claimed_amount_inr": 4_000, "limit_inr": 25_000,
                 "approved_amount_inr": 4_000, "decision": "AUTO_APPROVED", "reasons": [], "fraud_score": 0,
                 "created_at": d["created_at"]}  # fmt: skip
    (event,) = [e for e in env.world.events if e["event_type"] == "AGENT_COPILOT_DECIDED"]
    assert event["actor_role"] == "SYSTEM" and event["entity_type"] == "CLAIM" and event["entity_id"] == CLM_S
    assert event["data"]["decision"] == "AUTO_APPROVED"
    env.world.claims[CLM_S]["status"] = "SUBMITTED"  # even if it were still SUBMITTED, the decision is final
    assert run(env)["evaluated"] == 0 and len(env.world.approvals) == 1


def test_AGT_021_left_for_the_admin_with_reasons(env: Env):
    small_claim(env, amount=30_000)
    run(env)
    (d,) = decisions(env, "?decision=LEFT_FOR_ADMIN")
    assert (d["decision"], d["reasons"], d["approved_amount_inr"]) == ("LEFT_FOR_ADMIN", ["OVER_LIMIT"], None)
    assert env.world.approvals == []
    assert decisions(env, "?decision=AUTO_APPROVED") == []


def test_AGT_021_waits_on_missing_information_and_peer_failures(env: Env):
    small_claim(env, ready=False)
    env.world.assessments[CLM_S] = assessment(CLM_S, state="RUNNING", verdict=None)
    assert run(env)["waiting"] == 1 and decisions(env) == []
    env.world.assessments[CLM_S] = assessment(CLM_S)
    env.world.down.add("security")  # standing unknown: fail-closed
    assert run(env)["waiting"] == 1 and env.world.approvals == []
    env.world.down.clear()
    env.world.auto_approve_status = 503  # Claims / Billing failing: try again next pass
    assert run(env)["waiting"] == 1 and decisions(env) == []
    env.world.auto_approve_status = 200
    assert run(env)["auto_approved"] == 1


def test_AGT_021_banned_owner_and_claims_refusal(env: Env):
    small_claim(env)
    env.world.standings[ALICE_ID] = "BANNED"
    run(env)
    assert decisions(env)[0]["reasons"] == ["USER_BANNED"]


def test_AGT_021_claims_refusal_is_recorded(env: Env):
    small_claim(env)
    env.world.auto_approve_status = 409
    run(env)
    (d,) = decisions(env)
    assert (d["decision"], d["reasons"]) == ("LEFT_FOR_ADMIN", ["CLAIMS_REFUSED"])


def test_AGT_021_can_be_switched_off(make_env):
    env = make_env(agents_copilot_enabled=False)
    small_claim(env)
    stats = run(env)
    assert stats["enabled"] is False and stats["evaluated"] == 0 and stats["scanned"] == 3
    assert env.world.approvals == []
    status = env.client.get("/agents/copilot", headers=ADMIN).json()
    assert status == {"enabled": False, "limits_inr": {"AUTO": 5_000, "HEALTH": 25_000, "HOME": 50_000}}
