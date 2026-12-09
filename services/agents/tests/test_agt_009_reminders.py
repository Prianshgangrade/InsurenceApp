"""AGT-009: reminders (04 §10.5 step 2): an OPEN invoice due within 3 days; a policy ending in 8..30 days gets the
30-day reminder, within 7 days only the 7-day one; each once; a failing peer only skips its step."""

from tests.conftest import ALICE, ALICE_ID, BOB_ID, INV_A, POL_A, POL_B, Env


def _kinds(env: Env) -> list[str]:
    return sorted(u["kind"] for u in env.client.get("/agents/updates", headers=ALICE).json()["items"])


def test_AGT_009_invoice_due_soon(env: Env):  # today = 2026-12-12
    env.world.due_soon = [{"invoice_id": INV_A, "policy_id": POL_A, "owner_user_id": ALICE_ID, "amount_inr": 6_000,
                           "due_date": "2026-12-15"}]  # fmt: skip
    env.tick()
    (update,) = env.client.get("/agents/updates", headers=ALICE).json()["items"]
    assert update["kind"] == "INVOICE_DUE_SOON" and update["number"] == "INV-E1E1E1E1"
    assert update["message"] == "Invoice INV-E1E1E1E1 for ₹6,000 is due on 2026-12-15."
    env.tick()
    assert _kinds(env) == ["INVOICE_DUE_SOON"]  # once only
    calls = [c for c in env.world.calls if c[2] == "/internal/invoices/due-soon"]
    assert calls and "x-user-id" not in calls[0][3]


def test_AGT_009_policy_windows(env: Env):
    def ending(pid: str, owner: str, end: str) -> dict:
        return {"policy_id": pid, "owner_user_id": owner, "product_type": "AUTO", "end_date": end}

    env.world.expiring = [ending(POL_A, ALICE_ID, "2027-01-05"), ending(POL_B, BOB_ID, "2026-12-16")]  # 24 and 4 days
    env.tick()
    assert _kinds(env) == ["POLICY_EXPIRING_30"]
    env.clock.tick(17 * 24 * 3600)  # 2026-12-29: alice's policy now ends within 7 days
    env.tick()
    assert _kinds(env) == ["POLICY_EXPIRING_30", "POLICY_EXPIRING_7"]
    bob = [u["kind"] for u in env.client.get("/agents/updates", headers={**ALICE, "X-User-Id": BOB_ID}).json()["items"]]
    assert bob == ["POLICY_EXPIRING_7"]  # first seen inside 7 days: only the 7-day reminder
    env.tick()
    assert len(_kinds(env)) == 2


def test_AGT_009_one_failing_peer_skips_only_its_step(env: Env):
    env.world.down.add("billing")
    env.world.expiring = [{"policy_id": POL_A, "owner_user_id": ALICE_ID, "product_type": "AUTO",
                           "end_date": "2027-01-05"}]  # fmt: skip
    env.tick()
    assert _kinds(env) == ["POLICY_EXPIRING_30"]
