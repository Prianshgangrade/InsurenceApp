"""AGT-004: a turn with the rule planner (04 §10.2): the routing table, the reads made on behalf of the caller with the
caller's own headers, own records only, references, document answers with citations, tool failures."""

import pytest

from app.domain import planner_rules
from tests.conftest import ALICE, ALICE_ID, BOB_ID, CLM_A, INTERNAL_KEY, Env, rag_answer


@pytest.mark.parametrize(
    ("message", "tool", "args"),
    [
        ("what is happening with CLM-C1C1C1C1?", "get_claim", {"number": "CLM-C1C1C1C1"}),
        ("pol-a1a1a1a1 details", "get_policy", {"number": "POL-A1A1A1A1"}),
        ("where is my claim", "list_my_claims", {}),
        ("is a theft claim covered?", "ask_policy_documents", {"question": "is a theft claim covered?"}),
        ("when is my premium due", "list_my_invoices", {"status": "OPEN"}),
        ("did I get my money", "list_my_payouts", {}),
        ("when does my policy expire", "list_my_policies", {}),
        ("what is a deductible", "ask_policy_documents", {"question": "what is a deductible"}),
    ],
)
def test_AGT_004_routing_table(message, tool, args):
    assert planner_rules.plan(message) == (tool, args)


def test_AGT_004_reads_on_behalf_of_the_caller(env: Env):
    response = env.ask("show my claims", headers={**ALICE, "X-Request-Id": "req-agt-4"})
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ANSWERED" and body["planner"] == "rules" and body["guard"] == "PASSED"
    assert body["tools_used"] == ["list_my_claims"]
    assert "CLM-C1C1C1C1" in body["reply"] and "CLM-C2C2C2C2" not in body["reply"]  # bob's claim is not visible
    assert body["references"][0] == {"kind": "CLAIM", "id": CLM_A, "number": "CLM-C1C1C1C1"}
    assert CLM_A not in body["reply"]
    ((peer, method, path, headers),) = env.world.obo_calls()
    assert (peer, method, path) == ("claims", "GET", "/claims")
    assert headers["x-user-id"] == ALICE_ID and headers["x-user-role"] == "CLIENT"
    assert headers["x-internal-key"] == INTERNAL_KEY and headers["x-request-id"] == "req-agt-4"


def test_AGT_004_another_users_record_is_not_found(env: Env):
    body = env.ask("status of CLM-C2C2C2C2 please").json()  # bob's claim, asked by alice
    assert body["reply"] == "I could not find CLM-C2C2C2C2 among your records."
    assert all(h["x-user-id"] == ALICE_ID for *_, h in env.world.obo_calls())
    assert BOB_ID not in str(body)


def test_AGT_004_document_questions_and_failures(env: Env):
    body = env.ask("is theft of my car covered?").json()
    assert body["tools_used"] == ["ask_policy_documents"]
    assert body["citations"][0]["title"] == "Auto policy wording"
    assert "(Source: Auto policy wording, 3.1 Theft)" in body["reply"]
    env.world.rag_answer = rag_answer(status="ESCALATED", answer=None, citations=[])
    escalated = env.ask("what about meteor strikes?").json()
    assert escalated["status"] == "CANNOT_HELP" and "passed to our team" in escalated["reply"]
    env.world.down.add("claims")
    down = env.ask("show my claims").json()
    assert down["status"] == "ANSWERED" and "could not reach" in down["reply"]
