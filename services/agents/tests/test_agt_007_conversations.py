"""AGT-007: conversations (02 §11): history is fed to the model, list / read own conversations, and one
AGENT_TURN_COMPLETED event per answered turn with tool names only (no message text, no tool results)."""

from tests.conftest import ALICE, ALICE_ID, Env, chat_reply, final, tool_call


def test_AGT_007_history_list_and_read(fenv: Env):
    fenv.world.chat = [final("Hello! Ask me about your policies.")]
    first = fenv.ask("hi there").json()
    cid = first["conversation_id"]
    fenv.world.chat = [chat_reply(tool_calls=[tool_call("list_my_invoices")]), final("You have one open invoice.")]
    second = fenv.ask("any bills?", conversation_id=cid).json()
    assert second["conversation_id"] == cid
    sent = fenv.world.chat_requests[1]["messages"]
    assert [m["role"] for m in sent[:4]] == ["system", "user", "assistant", "user"]
    assert sent[1]["content"] == "hi there" and sent[2]["content"] == "Hello! Ask me about your policies."

    listing = fenv.client.get("/agents/assistant/conversations", headers=ALICE).json()
    assert listing["total"] == 1
    item = listing["items"][0]
    assert item["id"] == cid and item["title"] == "hi there" and item["message_count"] == 4
    assert item["agent"] == "self_service"
    convo = fenv.client.get(f"/agents/assistant/conversations/{cid}", headers=ALICE).json()
    assert [m["role"] for m in convo["messages"]] == ["user", "agent", "user", "agent"]
    assert convo["messages"][3]["text"] == "You have one open invoice."


def test_AGT_007_turn_event(env: Env):
    body = env.ask("show my claims, my email is alice@example.com").json()
    (event,) = [e for e in env.world.events if e["event_type"] == "AGENT_TURN_COMPLETED"]
    assert event["entity_type"] == "USER" and event["entity_id"] == ALICE_ID and event["actor_role"] == "CLIENT"
    assert event["data"] == {
        "agent": "self_service", "conversation_id": body["conversation_id"], "status": "ANSWERED",
        "tools": ["list_my_claims"], "planner": "rules", "guard": "PASSED", "pii_removed": ["EMAIL"],
    }  # fmt: skip
    text = str(event)
    assert "alice@example.com" not in text and "CLM-C1C1C1C1" not in text and "show my claims" not in text
