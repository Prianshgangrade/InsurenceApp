"""RAG-026: the sample wordings carry a "Documents required" section, so every product and claim type gets a READY
checklist; `python -m app.seed --refresh` replaces a changed seeded version without touching anything else."""

import json
import shutil

from app.domain.embedders import HashEmbedder
from app.repo.blobs import LocalBlobStore
from app.repo.store import Store
from app.seed import SEED_DIR, reseed, seed
from tests.cd_support import start_submission
from tests.conftest import HEALTH_POLICY_ID, HOME_POLICY_ID, OLD_POLICY_ID, POLICY_ID, ingest

AUTO_V1, AUTO_V2 = "auto-policy-v1.md", "auto-policy-v2.md"


def test_RAG_026_every_sample_wording_gives_a_ready_checklist(seeded):
    expected = {  # (policy, claim type) -> number of required documents (All claims + the type's own)
        (POLICY_ID, "ACCIDENT"): 5, (POLICY_ID, "THEFT"): 4, (POLICY_ID, "DAMAGE"): 4,
        (POLICY_ID, "OTHER"): 3, (POLICY_ID, "MEDICAL"): 2,
        (OLD_POLICY_ID, "ACCIDENT"): 5,  # wording v1 carries the same section
        (HEALTH_POLICY_ID, "MEDICAL"): 4, (HEALTH_POLICY_ID, "ACCIDENT"): 3, (HEALTH_POLICY_ID, "OTHER"): 2,
        (HOME_POLICY_ID, "DAMAGE"): 4, (HOME_POLICY_ID, "THEFT"): 4, (HOME_POLICY_ID, "ACCIDENT"): 4,
        (HOME_POLICY_ID, "OTHER"): 3,
    }  # fmt: skip
    for (policy_id, claim_type), count in expected.items():
        sub = start_submission(seeded, claim_type, policy_id)
        assert sub["checklist_status"] == "READY", (policy_id, claim_type)
        assert len(sub["requirements"]) == count, (policy_id, claim_type, [r["label"] for r in sub["requirements"]])
        assert all(r["label"] and r["code"] for r in sub["requirements"])
    theft = [r["label"] for r in start_submission(seeded, "THEFT", HOME_POLICY_ID)["requirements"]]
    assert theft == ["Photo ID", "Proof of ownership or tenancy", "FIR copy", "List of stolen items with values"]


def test_RAG_026_seed_refresh_replaces_a_changed_version_and_nothing_else(tmp_path):
    seed_dir = tmp_path / "seeds"
    seed_dir.mkdir()
    entries = [e for e in json.loads((SEED_DIR / "manifest.json").read_text()) if e["file"] in (AUTO_V1, AUTO_V2)]
    (seed_dir / "manifest.json").write_text(json.dumps(entries))
    for name in (AUTO_V1, AUTO_V2):
        shutil.copy(SEED_DIR / name, seed_dir / name)
    store, blobs, embedder = (
        Store(str(tmp_path / "rag.sqlite3")),
        LocalBlobStore(str(tmp_path / "blobs")),
        HashEmbedder(),
    )
    run = lambda fn: fn(store, blobs, embedder, seed_dir)  # noqa: E731
    doc_id = entries[0]["doc_id"]

    assert run(seed) == (2, 0)
    assert run(seed) == (0, 2)  # the plain seed stays idempotent
    assert run(reseed) == (0, 0, 2)  # nothing changed: nothing replaced
    v1_id = store.applicable_wording("AUTO", "2025-06-01")[0][0]["id"]

    # change v1 on disk while v2 (newer) is stored: only v1 is replaced, through the same ingest path
    (seed_dir / AUTO_V1).write_text((seed_dir / AUTO_V1).read_text().replace("within 30 days", "within 20 days"))
    assert run(seed) == (0, 2)  # plain seed does not touch stored versions
    assert "30 days" in " ".join(store.chunk_texts_for(doc_id, 1))
    assert run(reseed) == (0, 1, 1)
    assert "20 days" in " ".join(store.chunk_texts_for(doc_id, 1)) and "30 days" not in " ".join(
        store.chunk_texts_for(doc_id, 1)
    )
    assert b"within 20 days" in blobs.get(f"documents/{doc_id}/v1.md")  # the blob (system of record) follows
    assert (
        store.applicable_wording("AUTO", "2025-06-01")[0][0]["id"] != v1_id
    )  # a new stored version: new checklist key
    assert [r["version"] for r in store.applicable_wording("AUTO", "2026-12-01")[0]] == [2]
    assert run(reseed) == (0, 0, 2)

    # a version that is missing while a newer one is stored is added back (it could not go through POST /rag/documents)
    store2 = Store(str(tmp_path / "second.sqlite3"))
    only_v2 = tmp_path / "only-v2"
    only_v2.mkdir()
    (only_v2 / "manifest.json").write_text(json.dumps(entries[1:]))
    shutil.copy(SEED_DIR / AUTO_V2, only_v2 / AUTO_V2)
    assert seed(store2, blobs, embedder, only_v2) == (1, 0)
    assert reseed(store2, blobs, embedder, seed_dir) == (1, 0, 1)
    assert [r["version"] for r in store2.applicable_wording("AUTO", "2025-06-01")[0]] == [1]


def test_RAG_026_refresh_leaves_documents_added_by_an_admin_alone(seeded, tmp_path):
    note = ingest(
        seeded,
        title="Admin note",
        policy_plan_id="AUTO",
        effective_date="2026-02-01",
        content="# Note\n\n## Body\nSome text.\n",
    )
    assert reseed(seeded.store, seeded.blobs, HashEmbedder()) == (0, 0, 10)  # the real manifest: all 10 unchanged
    assert seeded.store.chunk_texts_for(note["doc_id"], 1) is not None
