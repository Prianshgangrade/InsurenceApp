"""RAG-008..RAG-012: answered shape, abstention, citation verifier, Claude generator, audit events."""

import json
import re
from collections.abc import Callable

import httpx

from app.clients.foundry import FoundryHttp
from app.config import Settings
from app.domain.generators import FoundryGenerator
from app.domain.models import Generated, Scope, Scored
from app.domain.verifier import verify_citations
from app.main import build_generator
from app.seed import seed
from tests.conftest import ADMIN, ALICE, ALICE_ID, Env, ask

QUESTION = "How many days do I have to report an incident?"


class SpyGenerator:
    """Records calls; replies with whatever the test scripted (default: cites the best chunk)."""

    name = "extractive"

    def __init__(self, reply: Generated | None = None):
        self.reply = reply
        self.calls = 0

    def generate(self, question: str, top: list[Scored], request_id: str) -> Generated:
        self.calls += 1
        return self.reply or Generated("An answer", [top[0].chunk.id])


def test_RAG_008_answered_response_is_grounded_and_cited(seeded: Env):
    body = ask(seeded, QUESTION, policy_plan_id="AUTO")
    assert set(body) == {
        "query_id",
        "status",
        "answer",
        "citations",
        "confidence",
        "escalation_reason",
        "generator",
        "pii_removed",
    }
    assert body["status"] == "ANSWERED" and body["escalation_reason"] is None and body["generator"] == "extractive"
    assert "15 days" in body["answer"]
    assert body["confidence"] >= 0.35 and round(body["confidence"], 3) == body["confidence"]
    stored_ids = {c.id for c in seeded.store.scoped_chunks(Scope("CLIENT", ALICE_ID, "2026-12-02", None))}
    assert body["citations"] and all(c["chunk_id"] in stored_ids for c in body["citations"])
    assert set(body["citations"][0]) == {"chunk_id", "doc_id", "title", "version", "section"}
    assert body["citations"][0]["section"].endswith("5. Making a claim") and body["citations"][0]["version"] == 2
    assert seeded.client.post("/rag/query", json={"question": "hi"}, headers=ALICE).status_code == 422  # too short
    assert seeded.client.post("/rag/query", json={"question": QUESTION, "x": 1}, headers=ALICE).status_code == 422


def test_RAG_009_confidence_gate_abstains_without_calling_the_generator(make_env: Callable[..., Env]):
    spy = SpyGenerator()
    env = make_env(generator=spy)
    empty = ask(env, QUESTION)
    assert empty["status"] == "ESCALATED" and empty["escalation_reason"] == "NO_ALLOWED_CONTEXT"
    assert empty["confidence"] == 0.0

    seed(env.store, env.blobs)
    off_topic = ask(env, "What is the capital of France?")
    assert off_topic["status"] == "ESCALATED" and off_topic["escalation_reason"] == "LOW_CONFIDENCE"
    assert off_topic["answer"] is None and off_topic["citations"] == [] and off_topic["generator"] is None
    assert 0 <= off_topic["confidence"] < 0.35
    private = ask(env, "What are the fraud red flags?")  # the SOP exists but a CLIENT may not see it
    assert private["status"] == "ESCALATED" and private["escalation_reason"] == "LOW_CONFIDENCE"
    assert spy.calls == 0  # the generator is never called on an abstention
    assert ask(env, "What are the fraud red flags?", headers=ADMIN)["status"] == "ANSWERED"  # an ADMIN may see it


def test_RAG_010_citation_verifier_drops_unknown_ids_and_escalates(make_env: Callable[..., Env]):
    assert verify_citations(["a", "x", "a", "b"], {"a", "b"}) == ["a", "b"]  # unknown + duplicate dropped, order kept
    assert verify_citations(["x"], {"a"}) == []

    spy = SpyGenerator()
    env = make_env(generator=spy)
    seed(env.store, env.blobs)
    real_id = ask(env, QUESTION)["citations"][0]["chunk_id"]  # a real top-5 chunk (the spy cites top[0] by default)
    spy.reply = Generated("Answer with one bad citation", ["not-a-chunk", real_id])
    mixed = ask(env, QUESTION)
    assert mixed["status"] == "ANSWERED" and [c["chunk_id"] for c in mixed["citations"]] == [real_id]

    spy.reply = Generated("Answer citing only invented sources", ["made-up-1", "made-up-2"])
    bad = ask(env, QUESTION)
    assert bad["status"] == "ESCALATED" and bad["escalation_reason"] == "CITATION_UNVERIFIED" and bad["answer"] is None
    spy.reply = Generated("   ", [real_id])
    assert ask(env, QUESTION)["escalation_reason"] == "CITATION_UNVERIFIED"  # an empty answer is not an answer


def test_RAG_011_foundry_generator_request_reply_and_failures(make_env: Callable[..., Env]):
    state: dict = {"text": json.dumps({"answer": "Within 15 days.", "citations": ["{ID}"]})}

    def foundry(request: httpx.Request) -> httpx.Response:
        state["request"] = request
        if "raise" in state:
            raise state["raise"]
        if "status" in state:
            return httpx.Response(state["status"], json={})
        prompt = json.loads(request.content)["messages"][1]["content"]
        first_chunk = re.search(r'<chunk id="([^"]+)"', prompt).group(1)  # cite a chunk we were really given
        text = state["text"].replace("{ID}", first_chunk)
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}]})

    http = FoundryHttp(
        "https://res.openai.azure.com/openai/v1", "key-secret-123", transport=httpx.MockTransport(foundry)
    )
    env = make_env(generator=FoundryGenerator(http, "chat-deploy"))
    seed(env.store, env.blobs)

    state["text"] = "```json\n" + state["text"] + "\n```"  # models often fence their JSON
    body = ask(env, QUESTION)
    assert body["status"] == "ANSWERED" and body["generator"] == "foundry" and body["answer"] == "Within 15 days."
    request = state["request"]
    sent = json.loads(request.content)
    assert request.url.path == "/openai/v1/chat/completions" and request.headers["api-key"] == "key-secret-123"
    assert "authorization" not in request.headers
    assert (
        sent["model"] == "chat-deploy"
        and sent["temperature"] == 0
        and sent["response_format"] == {"type": "json_object"}
    )
    assert sent["messages"][0]["role"] == "system" and "ONLY the context chunks" in sent["messages"][0]["content"]
    assert "15 days" in sent["messages"][1]["content"] and "<chunk id=" in sent["messages"][1]["content"]
    assert "key-secret-123" not in json.dumps(body)

    state["text"] = "sorry, plain text, no JSON"  # unparseable -> no citations -> verifier escalates
    assert ask(env, QUESTION)["escalation_reason"] == "CITATION_UNVERIFIED"
    state["status"] = 500
    failed = env.client.post("/rag/query", json={"question": QUESTION}, headers=ALICE)
    assert failed.status_code == 502 and failed.json()["error"]["code"] == "UPSTREAM_UNAVAILABLE"
    del state["status"]
    state["raise"] = httpx.ReadTimeout("slow")
    slow = env.client.post("/rag/query", json={"question": QUESTION}, headers=ALICE)
    assert slow.status_code == 504 and slow.json()["error"]["code"] == "UPSTREAM_TIMEOUT"

    both = {"internal_api_key": "k", "foundry_endpoint": "https://r.openai.azure.com/openai/v1", "foundry_api_key": "x"}
    assert build_generator(Settings(**both, foundry_chat_deployment="gpt")).name == "foundry"
    assert build_generator(Settings(**both)).name == "extractive"  # no chat deployment
    assert build_generator(Settings(internal_api_key="k", foundry_chat_deployment="gpt")).name == "extractive"  # no key


def test_RAG_012_every_query_emits_one_audit_event_best_effort(seeded: Env):
    answered = ask(seeded, QUESTION, headers={**ALICE, "X-Request-Id": "req-9"})
    (event,) = seeded.notify.events
    assert event["event_type"] == "RAG_QUERY_ANSWERED" and event["entity_type"] == "USER"
    assert event["actor_role"] == "CLIENT" and event["actor_user_id"] == event["entity_id"] == ALICE_ID
    assert event["notification"] is None and event["recipient_user_id"] is None
    assert event["data"]["query_id"] == answered["query_id"] and event["data"]["status"] == "ANSWERED"
    assert event["data"]["doc_ids"] and len(event["data"]["question"]) <= 200
    assert seeded.notify.headers[0]["x-request-id"] == "req-9" and seeded.notify.headers[0]["x-internal-key"]

    ask(seeded, "What is the capital of France?")
    escalated = seeded.notify.events[1]
    assert escalated["event_type"] == "RAG_QUERY_ESCALATED"
    assert escalated["recipient_user_id"] == escalated["actor_user_id"]
    assert escalated["notification"]["title"] == "Question escalated"
    assert escalated["data"]["escalation_reason"] == "LOW_CONFIDENCE"

    seeded.notify.status = 500
    assert ask(seeded, QUESTION)["status"] == "ANSWERED"  # notify rejects the event: the answer is unchanged
    seeded.notify.raises = True
    assert ask(seeded, QUESTION)["status"] == "ANSWERED"  # notify is down: the answer is unchanged
    assert len(seeded.notify.events) == 3
