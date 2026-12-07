"""RAG-004..RAG-007: chunker + tags, versioning, scope resolver, hybrid retrieval."""

from app.domain.chunker import MAX_WORDS, chunk_document
from app.domain.ingest import DocumentTags, build_chunks
from app.domain.models import Scope
from app.domain.retrieval import bm25_rank, dense_rank, retrieve, rrf
from app.domain.text import embed, terms
from tests.conftest import ADMIN, ADMIN_ID, ALICE_ID, BOB, BOB_ID, Env, ask, doc_body, ingest

POLICY = """# Wording

## 1. Cover
We cover accidental damage.

## 4. Exclusions
### 4.1 General exclusions
We do not pay for:
- racing
- intentional damage
- driving without a licence

### 4.2 Wear and tear
Normal wear and tear is not covered.
"""


def test_RAG_004_clause_aware_chunking_and_tags():
    chunks = chunk_document("Wording", POLICY)
    by_section = {c.section: c.text for c in chunks}
    assert "Wording > 4. Exclusions > 4.1 General exclusions" in by_section  # nested heading path kept
    exclusions = by_section["Wording > 4. Exclusions > 4.1 General exclusions"]
    assert exclusions.startswith("Wording > 4. Exclusions > 4.1 General exclusions\n")  # chunk starts with its path
    assert all(
        item in exclusions for item in ("- racing", "- intentional damage", "- driving without a licence")
    )  # list kept whole
    assert "Normal wear" not in exclusions  # a chunk never crosses a heading

    long_section = "## Long\n" + "\n\n".join(f"Paragraph {i} " + "word " * 120 for i in range(6))
    pieces = chunk_document("T", long_section)
    assert len(pieces) > 1 and all(
        len(p.text.split()) <= MAX_WORDS + 12 for p in pieces
    )  # 250 words + the heading path

    tags = DocumentTags("id-1", "doc-1", "POLICY_CLAUSE", "Wording", "AUTO", 3, "2026-01-01", "OWNER", ALICE_ID)
    stored = build_chunks(tags, POLICY)
    assert stored and all(
        (c.doc_id, c.doc_type, c.policy_plan_id, c.version, c.effective_date, c.visibility_role, c.owner_user_id)
        == ("doc-1", "POLICY_CLAUSE", "AUTO", 3, "2026-01-01", "OWNER", ALICE_ID)  # every scope tag on every chunk
        for c in stored
    )
    assert all(len(c.vector) == 256 and c.tokens == terms(c.text) for c in stored)  # dense + lexical both present


def test_RAG_005_versions_supersede_and_future_dates_are_hidden(env: Env):
    v1 = ingest(env, title="Wording", version=1, content="# W\n\n## 5. Claims\nReport an incident within 30 days.")
    ingest(
        env,
        doc_id=v1["doc_id"],
        title="Wording",
        version=2,
        content="# W\n\n## 5. Claims\nReport an incident within 15 days.",
    )
    r = env.client.post("/rag/documents", json=doc_body(doc_id=v1["doc_id"], version=2), headers=ADMIN)
    assert r.status_code == 422 and r.json()["error"]["details"][0]["field"] == "version"  # must be greater than stored
    answer = ask(env, "How many days to report an incident?")
    assert "15 days" in answer["answer"] and "30 days" not in answer["answer"]
    assert {c["version"] for c in answer["citations"]} == {2}  # the superseded version is never searched

    ingest(env, doc_id=v1["doc_id"], title="Wording", version=3, effective_date="2027-01-01",
           content="# W\n\n## 5. Claims\nReport an incident within 7 days.")  # fmt: skip
    still = ask(env, "How many days to report an incident?")
    assert "15 days" in still["answer"] and {c["version"] for c in still["citations"]} == {2}  # v3 not in force yet


def test_RAG_006_scope_filter_by_role_owner_and_plan(env: Env):
    marker = "zebracrossing"
    ingest(env, title="Public", content=f"# P\n\n## 1. A\nThe {marker} rule is public.")
    ingest(
        env,
        title="Alice only",
        visibility_role="OWNER",
        owner_user_id=ALICE_ID,
        content=f"# A\n\n## 1. A\nAlice {marker} note.",
    )
    ingest(
        env,
        title="Admin SOP",
        visibility_role="ADMIN",
        doc_type="CLAIM_SOP",
        content=f"# S\n\n## 1. A\nInternal {marker} checklist.",
    )
    ingest(env, title="Home only", policy_plan_id="HOME", content=f"# H\n\n## 1. A\nHome {marker} clause.")

    def visible(role: str, user_id: str, plan: str | None = None) -> set[str]:
        scope = Scope(role=role, user_id=user_id, today="2026-12-02", plan=plan)
        return {c.title for c in env.store.scoped_chunks(scope)}

    assert visible("CLIENT", ALICE_ID) == {"Public", "Alice only", "Home only"}  # never the ADMIN document
    assert visible("CLIENT", BOB_ID) == {"Public", "Home only"}  # never someone else's OWNER document
    assert visible("ADMIN", ADMIN_ID) == {"Public", "Alice only", "Admin SOP", "Home only"}
    assert visible("CLIENT", ALICE_ID, plan="AUTO") == {
        "Public",
        "Alice only",
    }  # plan-specific docs for other plans drop out
    assert visible("CLIENT", ALICE_ID, plan="HOME") == {"Public", "Alice only", "Home only"}

    bob = ask(env, f"What is the {marker} rule?", headers=BOB)
    assert {c["title"] for c in bob["citations"]} <= {
        "Public",
        "Home only",
    }  # end to end: Bob's answer cites no private doc


def test_RAG_007_hybrid_retrieval_fusion_and_rerank():
    docs = {
        "flood": "# F\n\n## 1. Flood\nFlood damage to the house is covered when the property is in a flood zone.",
        "fire": "# F\n\n## 1. Fire\nFire and explosion damage is covered.",
        "theft": "# T\n\n## 1. Theft\nTheft from an unoccupied property for more than 60 days is not covered.",
    }
    chunks = []
    for name, text in docs.items():
        chunks += build_chunks(
            DocumentTags(name, name, "POLICY_CLAUSE", name, None, 1, "2026-01-01", "PUBLIC", None), text
        )
    q = "is flood damage covered"
    by_id = {c.id: c for c in chunks}
    assert by_id[bm25_rank(terms(q), chunks)[0][0]].doc_id == "flood"  # lexical index finds it
    assert by_id[dense_rank(embed(q), chunks)[0][0]].doc_id == "flood"  # dense index finds it
    assert rrf([("a", 1.0), ("b", 0.5)], [("b", 1.0), ("c", 0.5)])[0] == "b"  # chunk ranked well by both wins
    top = retrieve(q, chunks)
    assert top[0].chunk.doc_id == "flood" and 0 < top[0].score <= 1
    assert [s.score for s in top] == sorted((s.score for s in top), reverse=True)
    many = [c for i in range(12) for c in build_chunks(
        DocumentTags(f"d{i}", f"d{i}", "POLICY_CLAUSE", f"d{i}", None, 1, "2026-01-01", "PUBLIC", None),
        f"# D\n\n## 1. S{i}\nFlood damage claim number {i} is covered.")]  # fmt: skip
    assert len(retrieve(q, many)) == 5  # at most the best five reach the generator
    assert retrieve("zzz qqq", chunks) == []  # no overlap at all -> nothing retrieved
