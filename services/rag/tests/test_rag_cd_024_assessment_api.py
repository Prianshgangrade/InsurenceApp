"""RAG-024: the assessment lifecycle (02 §8.1, 04 §6.9.4): POST /internal/claim-assessments answers 202, the work
runs in the background (RUNNING -> READY | FAILED), the ADMIN reads it, CLAIM_ASSESSED is audited, re-running is
idempotent."""

import logging

from app.seed import seed
from tests.cd_support import (
    FakeAnalyzer,
    FakeAssessor,
    assessment_request,
    cites_first_chunk,
    request_assessment,
    start_submission,
    upload,
    upload_all,
)
from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB_ID, CLAIM_ID, INTERNAL, POLICY_ID

OTHER_CLAIM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
FIELDS = {
    "claim_id", "submission_id", "policy_id", "state", "verdict", "summary", "reasons", "document_findings",
    "warnings", "wording", "claimed_amount_inr", "documented_amount_inr", "max_payable_inr", "assessor", "error",
    "created_at", "updated_at",
}  # fmt: skip


def _get(env, claim_id=CLAIM_ID, headers=ADMIN):
    return env.client.get(f"/rag/claim-assessments/{claim_id}", headers=headers)


def _ready_env(make_env, assessor=None):
    assessor = assessor or FakeAssessor(verdict=cites_first_chunk("ELIGIBLE"))
    env = make_env(analyzer=FakeAnalyzer(), assessor=assessor)
    seed(env.store, env.blobs)
    sid = start_submission(env)["id"]
    upload_all(env, sid)
    return env, sid, assessor


def test_RAG_024_a_claim_is_assessed_in_the_background_and_audited(make_env, caplog):
    caplog.set_level(logging.INFO)
    env, sid, assessor = _ready_env(make_env)
    assessor.probe = lambda: env.store.get_assessment(CLAIM_ID)["state"]

    # 202 at once; while the model runs the row is RUNNING; afterwards the ADMIN reads a READY assessment
    accepted = request_assessment(env, assessment_request(sid))
    assert (accepted.status_code, accepted.json()) == (202, {"claim_id": CLAIM_ID, "state": "RUNNING"})
    assert assessor.probed == "RUNNING"
    body = _get(env).json()
    assert set(body) == FIELDS
    assert (body["state"], body["verdict"], body["assessor"], body["error"]) == ("READY", "ELIGIBLE", "foundry", None)
    assert (body["claim_id"], body["submission_id"], body["policy_id"]) == (CLAIM_ID, sid, POLICY_ID)
    assert (body["claimed_amount_inr"], body["max_payable_inr"], body["documented_amount_inr"]) == (60000, 50000, None)
    assert body["warnings"] == [] and body["summary"] == "Recommendation for the officer."
    assert body["wording"] == {
        "doc_id": "5eed0001-0000-4000-8000-000000000001", "title": "Auto Insurance - Policy Wording", "version": 2,
        "effective_date": "2026-01-01", "as_of": "2026-12-01",
    }  # fmt: skip
    [reason] = body["reasons"]
    [clause] = reason["clauses"]
    assert set(clause) == {"chunk_id", "doc_id", "title", "version", "section"} and clause["version"] == 2
    assert [f["present"] for f in body["document_findings"]] == [True] * 5

    # what the model was given: the wording of the right version only, the claim facts, the documents' analysis
    facts, chunks = assessor.assess_calls[0]
    assert chunks and all(c.version == 2 and c.doc_id == clause["doc_id"] for c in chunks)
    assert facts["claim"] == {
        "claim_type": "ACCIDENT", "incident_date": "2026-12-01", "filed_on": "2026-12-02",
        "days_from_incident_to_filing": 1, "claimed_amount_inr": 60000,
        "description": "My car hit a divider on the highway.",
    }  # fmt: skip
    assert facts["policy"]["product_type"] == "AUTO" and facts["policy"]["start_date"] == "2026-12-01"
    assert all(r["provided"] for r in facts["required_documents"]) and len(facts["documents"]) == 5

    # CLAIM_ASSESSED: audited without document text or PII, no notification (the verdict is for the ADMIN only)
    [event] = [e for e in env.notify.events if e["event_type"] == "CLAIM_ASSESSED"]
    assert (event["entity_type"], event["entity_id"], event["actor_role"], event["actor_user_id"]) == (
        "CLAIM", CLAIM_ID, "SYSTEM", None,
    )  # fmt: skip
    assert event["notification"] is None and event["recipient_user_id"] is None
    assert event["data"] == {
        "verdict": "ELIGIBLE", "assessor": "foundry", "wording_version": 2, "warnings": [], "missing_documents": 0,
    }  # fmt: skip

    # the submission is now frozen and linked to the claim
    assert upload(env, sid, "driving-licence", b"%PDF-1.4 more text here, enough").status_code == 409
    sub = env.client.get(f"/rag/claim-submissions/{sid}", headers=ALICE).json()
    assert (sub["status"], sub["claim_id"]) == ("USED", CLAIM_ID)

    # only ADMIN reads it; unknown claims are 404
    assert _get(env, headers=ALICE).status_code == 403
    assert _get(env, claim_id=OTHER_CLAIM).status_code == 404

    # re-running the same claim is idempotent: one record, overwritten, created_at kept, audited again
    first_created = body["created_at"]
    again = request_assessment(env, assessment_request(sid, max_payable_inr=40000))
    assert again.status_code == 202
    rerun = _get(env).json()
    assert (rerun["state"], rerun["max_payable_inr"], rerun["created_at"]) == ("READY", 40000, first_created)
    assert len([e for e in env.notify.events if e["event_type"] == "CLAIM_ASSESSED"]) == 2


def test_RAG_024_failures_are_generic_and_rerunnable(make_env, caplog):
    caplog.set_level(logging.INFO)
    env, sid, assessor = _ready_env(make_env)

    assessor.error = RuntimeError("secret document text 4242 4242 4242 4242")
    assert request_assessment(env, assessment_request(sid)).status_code == 202
    failed = _get(env)
    assert failed.status_code == 200
    body = failed.json()
    assert (body["state"], body["verdict"], body["reasons"], body["warnings"], body["wording"]) == (
        "FAILED",
        None,
        [],
        [],
        None,
    )
    assert body["error"] == "The assessment could not be completed. Please run it again."
    assert "secret" not in failed.text and "4242" not in failed.text and "secret" not in caplog.text
    assert not [e for e in env.notify.events if e["event_type"] == "CLAIM_ASSESSED"]  # nothing to audit

    # Policy down at assessment time is a FAILED assessment too (the 202 itself never calls Policy)
    assessor.error = None
    env.policy.down = True
    assert request_assessment(env, assessment_request(sid)).status_code == 202
    assert _get(env).json()["state"] == "FAILED"
    env.policy.down = False

    # a re-run recovers
    assert request_assessment(env, assessment_request(sid)).status_code == 202
    assert _get(env).json()["state"] == "READY"

    # a RUNNING row (the moment between 202 and the result) has the same shape, with no verdict yet
    env.store.upsert_assessment(assessment_request(None, claim_id=OTHER_CLAIM), "2026-12-02T10:00:00.000Z")
    running = _get(env, OTHER_CLAIM).json()
    assert set(running) == FIELDS
    assert (running["state"], running["verdict"], running["summary"], running["reasons"]) == ("RUNNING", None, None, [])


def test_RAG_024_without_documents_or_a_model_the_officer_decides(make_env):
    # a claim with no submission: every required document is missing, so even an ELIGIBLE answer is held for review
    env, _, _ = _ready_env(make_env)
    assert request_assessment(env, assessment_request(None, claim_id=OTHER_CLAIM)).status_code == 202
    body = _get(env, OTHER_CLAIM).json()
    assert (body["state"], body["verdict"], body["submission_id"]) == ("READY", "NEEDS_REVIEW", None)
    assert [w["code"] for w in body["warnings"]] == ["MISSING_DOCUMENTS"]
    assert [f["present"] for f in body["document_findings"]] == [False] * 5

    # no Foundry chat model configured: assessor "none", NEEDS_REVIEW, the findings are still there
    plain = make_env(analyzer=FakeAnalyzer())
    seed(plain.store, plain.blobs)
    sid = start_submission(plain)["id"]
    upload_all(plain, sid)
    assert request_assessment(plain, assessment_request(sid)).status_code == 202
    none = _get(plain).json()
    assert (none["assessor"], none["verdict"], [w["code"] for w in none["warnings"]]) == (
        "none",
        "NEEDS_REVIEW",
        ["NO_MODEL"],
    )
    assert [f["present"] for f in none["document_findings"]] == [True] * 5


def test_RAG_024_the_internal_endpoint_checks_the_submission_the_key_and_the_shape(make_env):
    env, sid, _ = _ready_env(make_env)
    code = lambda response: (response.status_code, response.json()["error"]["code"])  # noqa: E731

    # SUBMISSION_MISMATCH: wrong owner, unknown submission, another claim's submission, another claim type / policy
    assert code(request_assessment(env, assessment_request(sid, owner_user_id=BOB_ID))) == (422, "SUBMISSION_MISMATCH")
    unknown = "55555555-5555-4555-8555-555555555555"
    assert code(request_assessment(env, assessment_request(unknown))) == (422, "SUBMISSION_MISMATCH")
    assert code(request_assessment(env, assessment_request(sid, claim_type="THEFT"))) == (422, "SUBMISSION_MISMATCH")
    other_policy = "22222222-2222-4222-8222-222222222222"
    assert code(request_assessment(env, assessment_request(sid, policy_id=other_policy))) == (
        422,
        "SUBMISSION_MISMATCH",
    )
    assert env.store.get_assessment(CLAIM_ID) is None  # nothing was recorded for a refused request
    assert request_assessment(env, assessment_request(sid)).status_code == 202
    assert code(request_assessment(env, assessment_request(sid, claim_id=OTHER_CLAIM))) == (422, "SUBMISSION_MISMATCH")

    # shape: unknown field / bad value -> 422 VALIDATION_ERROR (before any submission check)
    for bad in ({"extra": 1}, {"claimed_amount_inr": 0}, {"claim_type": "FIRE"}, {"incident_date": "soon"}):
        assert code(request_assessment(env, assessment_request(sid, **bad))) == (422, "VALIDATION_ERROR")
    assert code(env.client.post("/internal/claim-assessments", content=b"{", headers=INTERNAL)) == (400, "BAD_REQUEST")

    # the key is mandatory; user headers alone do not open an internal route, and are ignored when the key is there
    body = assessment_request(sid)
    assert env.client.post("/internal/claim-assessments", json=body).status_code == 401
    user_only = {"X-User-Id": ALICE_ID, "X-User-Role": "CLIENT"}
    assert env.client.post("/internal/claim-assessments", json=body, headers=user_only).status_code == 401
    assert (
        env.client.post("/internal/claim-assessments", json=body, headers={**INTERNAL, **user_only}).status_code == 202
    )
    wrong = {"X-Internal-Key": "wrong"}
    assert env.client.post("/internal/claim-assessments", json=body, headers=wrong).status_code == 401
