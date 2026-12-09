"""AGT-011: simulated email (04 §10.6): one outbox row + one .eml file per update, addressed by user id; turned off ->
`email = OFF`, no row, no file; AGENT_UPDATE_EMAILED without text; the ADMIN reads the outbox."""

from email import message_from_bytes, policy

from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB_ID, CLM_A, CLM_B, Env, feed_item


def test_AGT_011_email_is_written_to_the_outbox(env: Env):
    env.tick()
    env.world.feed = [feed_item(1, ALICE_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_A)]
    env.tick()
    (update,) = env.client.get("/agents/updates", headers=ALICE).json()["items"]
    assert update["email"] == "SIMULATED"
    outbox = env.client.get("/agents/outbox", headers=ADMIN).json()
    (mail,) = outbox["items"]
    assert mail["update_id"] == update["id"] and mail["recipient_user_id"] == ALICE_ID
    assert mail["to"] == f"user-{ALICE_ID}@example.invalid" and mail["subject"] == "We received your claim"
    assert mail["body"] == (
        "Hello,\n\nClaim CLM-C1C1C1C1 has been filed.\n\nWe will tell you when an officer starts the review.\n\n"
        "Your insurance team\n\n(Simulated email: it was not sent.)\n"
    )
    eml = message_from_bytes((env.mail_dir / mail["file"]).read_bytes(), policy=policy.default)
    assert eml["From"] == "updates@insure.local" and eml["To"] == mail["to"]
    assert eml["Subject"] == mail["subject"] and eml["Message-ID"] == f"<{mail['id']}@insure.local>"
    assert "Claim CLM-C1C1C1C1 has been filed." in eml.get_content()
    (event,) = [e for e in env.world.events if e["event_type"] == "AGENT_UPDATE_EMAILED"]
    assert event["entity_type"] == "CLAIM" and event["entity_id"] == CLM_A and event["actor_role"] == "SYSTEM"
    assert event["data"] == {"update_id": update["id"], "kind": "CLAIM_SUBMITTED", "recipient_user_id": ALICE_ID,
                             "summary_writer": "template", "guard": "PASSED"}  # fmt: skip
    assert event["notification"] is None


def test_AGT_011_email_off(env: Env):
    bob = {**ALICE, "X-User-Id": BOB_ID}
    assert env.client.put("/agents/preferences", json={"email_updates": False}, headers=bob).status_code == 200
    env.tick()
    env.world.feed = [feed_item(1, BOB_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_B)]
    env.tick()
    (update,) = env.client.get("/agents/updates", headers=bob).json()["items"]
    assert update["email"] == "OFF"
    assert env.client.get("/agents/outbox", headers=ADMIN).json()["total"] == 0
    assert not env.mail_dir.exists() or not list(env.mail_dir.iterdir())
    assert not [e for e in env.world.events if e["event_type"] == "AGENT_UPDATE_EMAILED"]


def test_AGT_011_outbox_filter(env: Env):
    env.tick()
    env.world.feed = [feed_item(1, ALICE_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_A),
                      feed_item(2, BOB_ID, "CLAIM_SUBMITTED", "CLAIM", CLM_B)]  # fmt: skip
    env.tick()
    assert env.client.get("/agents/outbox", headers=ADMIN).json()["total"] == 2
    only = env.client.get(f"/agents/outbox?recipient_user_id={BOB_ID}", headers=ADMIN).json()
    assert [m["recipient_user_id"] for m in only["items"]] == [BOB_ID]
