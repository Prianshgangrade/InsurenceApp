"""AGT-008: the update loop reads Notify's feed (04 §10.5 step 1): the first run only moves the cursor (no flood of
history); later items of the eight kinds become updates for their user, other kinds are skipped; every update is
created exactly once (also after a restart); Notify down -> nothing lost, retried next tick."""

from tests.conftest import ALICE, ALICE_ID, BOB, BOB_ID, CLM_A, CLM_B, POL_A, Env, feed_item


def test_AGT_008_first_run_skips_history(env: Env):
    env.world.feed = [feed_item(1, ALICE_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_A)]
    assert env.tick()["created"] == 0
    assert env.client.get("/agents/updates", headers=ALICE).json()["total"] == 0
    env.world.feed.append(feed_item(2, ALICE_ID, "CLAIM_UNDER_REVIEW", "CLAIM", CLM_A))
    assert env.tick()["created"] == 1
    (update,) = env.client.get("/agents/updates", headers=ALICE).json()["items"]
    assert update["kind"] == "CLAIM_UNDER_REVIEW" and update["number"] == "CLM-C1C1C1C1"
    assert update["title"] == "Your claim is being reviewed"
    assert update["message"] == "An officer is now reviewing claim CLM-C1C1C1C1."
    assert update["next_step"] == "Nothing to do for now; we will tell you the decision."


def test_AGT_008_kinds_users_and_exactly_once(env: Env):
    env.tick()  # empty feed: the next items all count
    env.world.feed = [
        feed_item(1, ALICE_ID, "POLICY_ACTIVATED", "POLICY", POL_A),
        feed_item(2, BOB_ID, "CLAIM_REJECTED", "CLAIM", CLM_B),
        feed_item(3, ALICE_ID, "RAG_QUERY_ESCALATED", "USER", ALICE_ID),  # not an update kind
        feed_item(4, ALICE_ID, "PAYMENT_FAILED", "PAYMENT", "00000000-0000-4000-8000-0000000000ff"),
    ]
    assert env.tick() == {"created": 3, "skipped": 0}
    alice = env.client.get("/agents/updates", headers=ALICE).json()
    assert {u["kind"] for u in alice["items"]} == {"POLICY_ACTIVATED", "PAYMENT_FAILED"}
    payment = next(u for u in alice["items"] if u["kind"] == "PAYMENT_FAILED")
    assert payment["number"] is None and "declined" in payment["message"]
    bob = env.client.get("/agents/updates", headers=BOB).json()
    assert [u["kind"] for u in bob["items"]] == ["CLAIM_REJECTED"]

    env.app.state.store.set_state("feed_cursor", "", "2026-12-12T10:00:00.000Z")  # replay the whole feed
    assert env.tick()["created"] == 0


def test_AGT_008_notify_down_loses_nothing(env: Env):
    env.tick()
    env.world.down.add("notify")
    env.world.feed = [feed_item(1, ALICE_ID, "CLAIM_PAID", "CLAIM", CLM_A)]
    assert env.tick()["created"] == 0
    env.world.down.clear()
    assert env.tick()["created"] == 1
