"""AGT-010: the email summary (04 §10.5 step 5): the record is read on behalf of the update's recipient (CLIENT), the
model writes the summary from that projection, the fact guard checks it; any failure -> the fixed text."""

import json

import httpx

from tests.conftest import ALICE, ALICE_ID, CLM_A, INV_A, POL_A, Env, chat_reply, feed_item

GOOD = "Claim CLM-C1C1C1C1 on policy POL-A1A1A1A1 is now approved for ₹35,000. The payout is being prepared."


def _approved(env: Env) -> None:
    env.world.claims[CLM_A].update(status="APPROVED", approved_amount_inr=35_000)
    env.tick()  # first run
    env.world.feed = [feed_item(1, ALICE_ID, "CLAIM_APPROVED", "CLAIM", CLM_A)]


def _only_update(env: Env) -> dict:
    (update,) = env.client.get("/agents/updates", headers=ALICE).json()["items"]
    return update


def test_AGT_010_model_writes_a_guarded_summary(fenv: Env):
    _approved(fenv)
    fenv.world.chat = [chat_reply(json.dumps({"summary": GOOD}))]
    fenv.tick()
    update = _only_update(fenv)
    assert update["summary"] == GOOD and update["summary_writer"] == "foundry"
    ((_, _, path, headers),) = fenv.world.obo_calls()
    assert path == f"/claims/{CLM_A}" and headers["x-user-id"] == ALICE_ID and headers["x-user-role"] == "CLIENT"
    prompt = fenv.world.chat_requests[0]["messages"][1]["content"]
    payload = json.loads(prompt)
    assert payload["record"]["claim"]["approved_amount_inr"] == 35_000
    assert payload["update"]["title"] == "Your claim was approved"
    assert "description" not in payload["record"]["claim"] and CLM_A not in prompt and "tools" not in \
        fenv.world.chat_requests[0]  # fmt: skip


def test_AGT_010_fallbacks(fenv: Env):
    _approved(fenv)
    fenv.world.chat = [chat_reply(json.dumps({"summary": "Approved for ₹1,00,000, paid on 2026-12-24!"}))]
    fenv.tick()
    update = _only_update(fenv)
    assert update["summary_writer"] == "template"
    assert update["summary"] == (
        "Claim CLM-C1C1C1C1 has been approved and the payout is being prepared.\n\nWe will tell you when the money "
        "is sent."
    )
    fenv.world.feed.append(feed_item(2, ALICE_ID, "POLICY_ACTIVATED", "POLICY", POL_A))
    fenv.world.chat = [httpx.ConnectError("down")]
    fenv.tick()
    activated = next(u for u in fenv.client.get("/agents/updates", headers=ALICE).json()["items"]
                     if u["kind"] == "POLICY_ACTIVATED")  # fmt: skip
    assert activated["summary_writer"] == "template"


def test_AGT_010_invoice_reminder_summary_uses_the_invoice(fenv: Env):
    fenv.tick()
    fenv.world.due_soon = [{"invoice_id": INV_A, "policy_id": POL_A, "owner_user_id": ALICE_ID, "amount_inr": 6_000,
                            "due_date": "2026-12-15"}]  # fmt: skip
    text = "Your premium invoice INV-E1E1E1E1 of ₹6,000 for policy POL-A1A1A1A1 is due on 2026-12-15."
    fenv.world.chat = [chat_reply(json.dumps({"summary": text}))]
    fenv.tick()
    update = _only_update(fenv)
    assert update["summary"] == text and update["summary_writer"] == "foundry"


def test_AGT_010_no_model_means_fixed_text_and_no_record_read(env: Env):
    _approved(env)
    env.tick()
    assert _only_update(env)["summary_writer"] == "template"
    assert env.world.obo_calls() == []
