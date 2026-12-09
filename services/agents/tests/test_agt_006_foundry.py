"""AGT-006: the Foundry planner (04 §10.2): tool calling with the caller's rights, tool output as neutralised data, the
fact guard (a hallucinated number / amount is replaced by the rendered tool results), the limits, and the error
mapping (model down -> 502, timeout -> 504)."""

import json

import httpx

from tests.conftest import ALICE, ALICE_ID, Env, chat_reply, final, tool_call


def test_AGT_006_tool_call_then_answer(fenv: Env):
    fenv.world.chat = [
        chat_reply(tool_calls=[tool_call("get_claim", {"number": "CLM-C1C1C1C1"})]),
        final("Your claim CLM-C1C1C1C1 for ₹45,000 is under review since 2026-12-04."),
    ]
    body = fenv.ask("how is my bumper claim going?").json()
    assert body["planner"] == "foundry" and body["guard"] == "PASSED" and body["status"] == "ANSWERED"
    assert body["reply"] == "Your claim CLM-C1C1C1C1 for ₹45,000 is under review since 2026-12-04."
    assert body["tools_used"] == ["get_claim"] and body["references"][0]["number"] == "CLM-C1C1C1C1"
    first, second = fenv.world.chat_requests
    assert first["model"] == "gpt-4o" and first["temperature"] == 0
    assert {t["function"]["name"] for t in first["tools"]} >= {"list_my_claims", "ask_policy_documents"}
    tool_msg = second["messages"][-1]
    assert tool_msg["role"] == "tool" and tool_msg["tool_call_id"] == "call_1"
    data = json.loads(tool_msg["content"])
    assert data["claim"]["number"] == "CLM-C1C1C1C1"
    assert "description" not in data["claim"] and "c1c1c1c1-" not in tool_msg["content"]  # no ids, no client text
    assert all(h["x-user-id"] == ALICE_ID for *_, h in fenv.world.obo_calls())


def test_AGT_006_hallucinations_are_replaced(fenv: Env):
    fenv.world.chat = [
        chat_reply(tool_calls=[tool_call("list_my_claims")]),
        final("Good news: CLM-C1C1C1C1 was approved for ₹99,999 and will be paid on 2026-12-20."),
    ]
    body = fenv.ask("is my claim approved?").json()
    assert body["guard"] == "REPLACED" and "₹99,999" not in body["reply"]
    assert body["reply"].startswith("Your claims (1):")


def test_AGT_006_no_tools_cannot_help_and_bad_json(fenv: Env):
    fenv.world.chat = [final("", status="CANNOT_HELP")]
    body = fenv.ask("write me a poem").json()
    assert body["status"] == "CANNOT_HELP" and body["reply"].startswith("I can help with your policies")
    fenv.world.chat = [chat_reply("not json at all")]
    body = fenv.ask("hello").json()
    assert body["guard"] == "REPLACED" and body["status"] == "CANNOT_HELP"


def test_AGT_006_limits(fenv: Env):
    calls = [tool_call("list_my_policies", call_id=f"c{i}") for i in range(4)]
    fenv.world.chat = [chat_reply(tool_calls=calls), chat_reply(tool_calls=calls)]  # 8 calls asked, 6 allowed
    body = fenv.ask("loop forever").json()
    assert body["tools_used"] == ["list_my_policies"] * 6 and body["guard"] == "REPLACED"
    assert len(fenv.world.chat_requests) == 2
    fenv.world.chat_requests.clear()
    fenv.world.chat = [chat_reply(tool_calls=[tool_call("list_my_invoices", call_id=f"x{i}")]) for i in range(5)]
    body = fenv.ask("keep going").json()
    assert len(fenv.world.chat_requests) == 4 and body["tools_used"] == ["list_my_invoices"] * 4


def test_AGT_006_unknown_tool_and_bad_arguments(fenv: Env):
    bad = {"id": "c9", "type": "function", "function": {"name": "pay_invoice", "arguments": "{oops"}}
    fenv.world.chat = [chat_reply(tool_calls=[bad]), final("I cannot do that.", status="CANNOT_HELP")]
    body = fenv.ask("pay my invoice").json()
    assert body["status"] == "CANNOT_HELP" and fenv.world.obo_calls() == []
    assert json.loads(fenv.world.chat_requests[1]["messages"][-1]["content"]) == {"error": "unavailable"}


def test_AGT_006_model_failures(fenv: Env):
    fenv.world.chat = []  # the fake answers 500
    down = fenv.ask("show my claims")
    assert down.status_code == 502 and down.json()["error"]["code"] == "UPSTREAM_UNAVAILABLE"
    fenv.world.chat = [httpx.ReadTimeout("slow")]
    slow = fenv.ask("show my claims")
    assert slow.status_code == 504 and slow.json()["error"]["code"] == "UPSTREAM_TIMEOUT"
    assert fenv.client.get("/agents/assistant/conversations", headers=ALICE).json()["total"] == 0
