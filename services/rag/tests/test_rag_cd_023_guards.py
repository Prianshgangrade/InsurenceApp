"""RAG-023: finalize_assessment, the pure guards of 04 §6.9.4. The model only recommends: clauses must be real, an
ELIGIBLE verdict cannot survive missing / doubtful documents, amounts only ever raise a warning."""

import pytest

from app.domain.assessment import finalize_assessment

CLAUSE = {"chunk_id": "c1", "doc_id": "d1", "title": "Auto wording", "version": 2, "section": "4. Exclusions"}
CITATIONS = {"c1": CLAUSE, "c2": {**CLAUSE, "chunk_id": "c2", "section": "5. Making a claim"}}
WORDING = {"doc_id": "d1", "title": "Auto wording", "version": 2, "effective_date": "2026-01-01", "as_of": "2026-12-01"}
REQS = [{"code": "photo-id", "label": "Photo ID", "description": None},
        {"code": "estimate", "label": "Repair estimate", "description": None}]  # fmt: skip


def doc(code, status="ACCEPTED", total=None, issues=()):
    return {"requirement_code": code, "status": status,
            "analysis": {"summary": "fine", "issues": list(issues), "total_amount_inr": total}}  # fmt: skip


BOTH = [doc("photo-id"), doc("estimate", total=60000)]
GOOD_MODEL = {"verdict": "ELIGIBLE", "summary": "Covered.", "reasons": [{"finding": "Covered", "clause_ids": ["c1"]}]}


def run(model=GOOD_MODEL, documents=BOTH, wording=WORDING, assessor="foundry", status="READY", claimed=60000):
    return finalize_assessment(
        checklist_status=status, requirements=REQS if status != "NO_REQUIREMENTS" else [], documents=documents,
        citations=CITATIONS, wording=wording, model=model, assessor=assessor, claimed_amount_inr=claimed,
        max_payable_inr=50000,
    )  # fmt: skip


def codes(result):
    return [w["code"] for w in result["warnings"]]


def test_RAG_023_a_clean_eligible_recommendation_passes_through_with_its_clauses():
    result = run()
    assert (result["verdict"], result["summary"], result["warnings"]) == ("ELIGIBLE", "Covered.", [])
    assert result["reasons"] == [{"finding": "Covered", "clauses": [CLAUSE]}]  # citations come from the stored chunk
    assert [(f["requirement_code"], f["present"], f["status"]) for f in result["document_findings"]] == [
        ("photo-id", True, "ACCEPTED"), ("estimate", True, "ACCEPTED"),
    ]  # fmt: skip
    assert (result["documented_amount_inr"], result["max_payable_inr"], result["claimed_amount_inr"]) == (
        60000,
        50000,
        60000,
    )
    assert result["wording"] == WORDING and result["assessor"] == "foundry"


@pytest.mark.parametrize(
    ("model", "verdict", "warnings"),
    [
        # guard 1+2: a clause the model was never given is dropped; no reason left -> NEEDS_REVIEW
        (
            {**GOOD_MODEL, "reasons": [{"finding": "x", "clause_ids": ["made-up"]}]},
            "NEEDS_REVIEW",
            ["CITATION_UNVERIFIED"],
        ),
        ({"verdict": "NOT_ELIGIBLE", "summary": "No.", "reasons": []}, "NEEDS_REVIEW", ["CITATION_UNVERIFIED"]),
        ({"verdict": "ELIGIBLE", "reasons": "not a list"}, "NEEDS_REVIEW", ["CITATION_UNVERIFIED"]),
        # a bad verdict string is never trusted
        ({**GOOD_MODEL, "verdict": "APPROVE"}, "NEEDS_REVIEW", []),
        # NEEDS_REVIEW needs no citation
        ({"verdict": "NEEDS_REVIEW", "summary": "Unclear.", "reasons": []}, "NEEDS_REVIEW", []),
        # real + made-up clause in one reason: the real one is kept
        ({**GOOD_MODEL, "reasons": [{"finding": "Covered", "clause_ids": ["made-up", "c2"]}]}, "ELIGIBLE", []),
    ],
)  # fmt: skip
def test_RAG_023_clauses_must_be_real(model, verdict, warnings):
    result = run(model=model)
    assert result["verdict"] == verdict and codes(result) == warnings
    if verdict == "ELIGIBLE":
        assert [c["chunk_id"] for c in result["reasons"][0]["clauses"]] == ["c2"]
    if "CITATION_UNVERIFIED" in warnings:
        assert result["reasons"] == []


def test_RAG_023_missing_or_doubtful_documents_downgrade_eligible_but_not_not_eligible():
    missing = run(documents=[doc("photo-id")])
    assert missing["verdict"] == "NEEDS_REVIEW" and codes(missing) == ["MISSING_DOCUMENTS"]
    assert missing["warnings"][0]["message"] == "Missing required documents: Repair estimate."
    assert [f["present"] for f in missing["document_findings"]] == [True, False]
    assert missing["document_findings"][1]["finding"] == "Not provided."

    doubtful = run(documents=[doc("photo-id", "NEEDS_ATTENTION", issues=["Blurred"]), doc("estimate", total=60000)])
    assert doubtful["verdict"] == "NEEDS_REVIEW" and codes(doubtful) == ["DOCUMENT_NEEDS_ATTENTION"]
    assert doubtful["document_findings"][0]["finding"] == "Blurred"
    assert doubtful["reasons"]  # the model's reasons are still shown to the officer

    not_eligible = {
        "verdict": "NOT_ELIGIBLE",
        "summary": "Excluded.",
        "reasons": [{"finding": "x", "clause_ids": ["c1"]}],
    }
    kept = run(model=not_eligible, documents=[])
    assert kept["verdict"] == "NOT_ELIGIBLE" and codes(kept) == ["MISSING_DOCUMENTS"]


def test_RAG_023_the_documents_clause_is_never_a_ground_of_ineligibility():
    docs_clause = {**CLAUSE, "chunk_id": "c3", "section": "5A. Documents required for a claim > All claims"}

    def run_with(reasons):
        model = {"verdict": "NOT_ELIGIBLE", "summary": "No.", "reasons": reasons}
        return finalize_assessment(
            checklist_status="READY",
            requirements=REQS,
            documents=[doc("photo-id")],
            citations={**CITATIONS, "c3": docs_clause},
            wording=WORDING,
            model=model,
            assessor="foundry",
            claimed_amount_inr=60000,
            max_payable_inr=50000,
        )

    only_docs = run_with([{"finding": "RC missing", "clause_ids": ["c3"]}])
    assert only_docs["verdict"] == "NEEDS_REVIEW" and only_docs["reasons"] == []
    assert codes(only_docs) == ["MISSING_DOCUMENTS"]

    mixed = run_with(
        [{"finding": "RC missing", "clause_ids": ["c3"]}, {"finding": "Excluded cause", "clause_ids": ["c1"]}]
    )
    assert mixed["verdict"] == "NOT_ELIGIBLE"  # a real exclusion stays, the documents reason is dropped
    assert [r["finding"] for r in mixed["reasons"]] == ["Excluded cause"]


@pytest.mark.parametrize(
    ("totals", "claimed", "documented", "warn"),
    [
        ([None, None], 60000, None, False),  # no document carries a total: nothing to compare
        ([30000, 20000], 60000, 50000, True),  # sums to less than the claim
        ([40000, 20000], 60000, 60000, False),  # equal: fine
        ([70000, None], 60000, 70000, False),  # more than claimed: fine
    ],
)
def test_RAG_023_amount_support_is_a_warning_only(totals, claimed, documented, warn):
    docs = [doc("photo-id", total=totals[0]), doc("estimate", total=totals[1])]
    result = run(documents=docs, claimed=claimed)
    assert result["documented_amount_inr"] == documented
    assert ("AMOUNT_NOT_SUPPORTED" in codes(result)) is warn
    assert result["verdict"] == "ELIGIBLE" and result["max_payable_inr"] == 50000  # untouched
    if warn:
        assert result["warnings"][0]["message"] == f"Claimed Rs {claimed} but the documents support Rs {documented}."


def test_RAG_023_no_model_and_no_wording_always_go_to_the_officer():
    none = run(model=None, assessor="none")
    assert (none["verdict"], codes(none), none["reasons"]) == ("NEEDS_REVIEW", ["NO_MODEL"], [])
    assert len(none["document_findings"]) == 2  # findings are still produced

    no_wording = run(model=None, wording=None, status="NO_WORDING")
    assert (no_wording["verdict"], codes(no_wording), no_wording["wording"]) == ("NEEDS_REVIEW", ["NO_WORDING"], None)
    # even a (misbehaving) model answer is ignored when there is no wording to be grounded in
    assert run(model=GOOD_MODEL, wording=None, status="NO_WORDING")["verdict"] == "NEEDS_REVIEW"

    both = run(model=None, wording=None, assessor="none", status="NO_WORDING")
    assert codes(both) == ["NO_WORDING", "NO_MODEL"]

    free = run(status="NO_REQUIREMENTS", documents=[])  # wording lists no documents: not a reason to refuse
    assert free["verdict"] == "ELIGIBLE" and codes(free) == ["NO_REQUIRED_DOCUMENTS"]
    assert free["document_findings"] == []
