"""RAG-015: PII redaction before anything is used. RAG-016: process questions are answered from the how-it-works
documents."""

import json

from app.domain.embedders import HashEmbedder
from app.domain.models import Generated, Scored
from app.domain.redact import redact
from tests.conftest import ALICE, Env, ask


def test_RAG_015_pii_is_redacted_before_anything_uses_the_question(make_env):
    # pure vectors, in the contracted order of kinds
    assert redact("my PAN is abcde1234f and aadhaar 1234 5678 9012") == (
        "my PAN is [PAN] and aadhaar [AADHAAR]",
        ["AADHAAR", "PAN"],
    )
    assert redact("call +91 9876543210 now") == ("call [PHONE] now", ["PHONE"])
    clean, kinds = redact("mail alice@example.com, card 4111 1111 1111 1111, phone 98765-43210? 9876543210")
    assert clean == "mail [EMAIL], card [CARD], phone 98765-43210? [PHONE]" and kinds == ["EMAIL", "CARD", "PHONE"]
    assert redact("How many days do I have to report an incident?") == (
        "How many days do I have to report an incident?",
        [],
    )
    assert redact("policy number POL-3FA85F64 for 500000 rupees") == (
        "policy number POL-3FA85F64 for 500000 rupees",
        [],
    )

    # end to end: what the embedder, the generator, the audit event and the response see
    seen = {"embed": [], "generate": []}

    class SpyEmbedder(HashEmbedder):
        def embed(self, text, **kw):
            seen["embed"].append(text)
            return super().embed(text, **kw)

    class SpyGenerator:
        name = "extractive"

        def generate(self, question: str, top: list[Scored], request_id: str) -> Generated:
            seen["generate"].append(question)
            return Generated("Report within 15 days.", [top[0].chunk.id])

    env = make_env(generator=SpyGenerator(), embedder=SpyEmbedder())
    from app.seed import seed

    seed(env.store, env.blobs)
    secret = "ABCDE1234F"
    body = ask(
        env,
        f"My PAN is {secret} and phone 9876543210. How many days do I have to report an incident?",
        policy_plan_id="AUTO",
    )
    assert body["status"] == "ANSWERED" and body["pii_removed"] == ["PAN", "PHONE"]
    assert ask(env, "How many days do I have to report an incident?")["pii_removed"] == []
    everything = json.dumps([seen, env.notify.events, body])
    for raw in (secret, "9876543210"):
        assert raw not in everything  # not embedded, not sent to the generator, not audited, not echoed
    assert "[PAN]" in env.notify.events[0]["data"]["question"] and "[PHONE]" in seen["generate"][0]


def test_RAG_016_process_questions_are_answered_from_the_how_it_works_documents(seeded: Env):
    cases = {
        "How long is a quote valid and when does my cover start?": ("How to get a quote", ["24 hours", "paid"]),
        "How do I file a claim and what documents should I keep?": ("How to file a claim", ["Active policy"]),
        "What if activation fails after my payment succeeded?": (
            "Payments and invoices",
            ["Retry activation"],
        ),
        "Is my PAN encrypted and who can see my personal details?": ("Your details and privacy", ["encrypted"]),
    }
    for question, (title_part, expected) in cases.items():
        body = ask(seeded, question, headers=ALICE)
        assert body["status"] == "ANSWERED", (question, body["confidence"])
        assert any(title_part in c["title"] for c in body["citations"]), (
            question,
            [c["title"] for c in body["citations"]],
        )
        assert all(word in body["answer"] for word in expected), (question, body["answer"])
