"""RAG-025: claim documents are full of personal data (04 §6.9.6). The raw file stays in the private blob container and
goes only to its owner / ADMIN; everything derived from it is redacted before it reaches the model, the store, the
logs, the audit event or any API response."""

import json
import logging
import re
import sqlite3

from app.domain.analyzers import FoundryDocumentAnalyzer
from app.domain.assessors import FoundryAssessor
from app.seed import seed
from tests.cd_support import FakeFoundry, assessment_request, make_pdf, request_assessment, start_submission, upload
from tests.conftest import ADMIN, ALICE, CLAIM_ID

EMAIL, AADHAAR, PAN, PHONE = "alice.sharma@example.com", "1234 5678 9012", "ABCDE1234F", "9876543210"
SECRETS = [EMAIL, AADHAAR, PAN, PHONE, "1234 5678", "5678 9012"]
CODE = "photo-id-of-the-policy-holder"


def _model(body):
    system, user = body["messages"][0]["content"], body["messages"][1]["content"]
    if system.startswith("You check ONE document"):  # a (careless) model echoing personal data in its summary
        return {
            "readable": True, "detected_type": "photo ID", "matches_requirement": True, "document_date": None,
            "total_amount_inr": None, "summary": f"Photo ID, Aadhaar {AADHAAR}, mail {EMAIL}.", "issues": [],
        }  # fmt: skip
    chunk_id = re.search(r'<chunk id="([^"]+)"', user).group(1)
    return {
        "verdict": "NEEDS_REVIEW", "summary": f"Contact {PHONE} for details.",
        "reasons": [{"finding": f"See {PAN}.", "clause_ids": [chunk_id]}],
    }  # fmt: skip


def test_RAG_025_personal_data_never_leaves_the_raw_file(make_env, caplog):
    caplog.set_level(logging.DEBUG)
    foundry = FakeFoundry(reply=_model)
    env = make_env(
        analyzer=FoundryDocumentAnalyzer(foundry.http(), "gpt-test"),
        assessor=FoundryAssessor(foundry.http(), "gpt-test"),
    )
    seed(env.store, env.blobs)
    sub = start_submission(env)
    text = f"Government photo ID of the policy holder. Mail {EMAIL} Aadhaar {AADHAAR} PAN {PAN} phone {PHONE}"
    pdf = make_pdf(text)

    # upload: the model request carries redaction tokens, never the values
    view = upload(env, sub["id"], CODE, pdf).json()
    [analysis_request] = foundry.requests
    sent = analysis_request["messages"][1]["content"]
    assert all(s not in sent for s in SECRETS)
    assert all(token in sent for token in ("[EMAIL]", "[AADHAAR]", "[PAN]", "[PHONE]"))
    # ...the stored excerpt and the model's own (leaky) summary are redacted too
    row = env.store.claim_document(sub["id"], CODE)
    assert "[EMAIL]" in row["excerpt"] and all(s not in row["excerpt"] for s in SECRETS)
    assert view["documents"][0]["analysis"]["summary"] == "Photo ID, Aadhaar [AADHAAR], mail [EMAIL]."

    # the raw file itself is evidence: unmasked in the blob container, served to the owner and ADMIN only
    assert EMAIL.encode() in env.blobs.get(row["blob_name"])
    file_url = f"/rag/claim-submissions/{sub['id']}/documents/{CODE}/file"
    assert env.client.get(file_url, headers=ALICE).content == pdf
    assert env.client.get(file_url, headers=ADMIN).content == pdf

    # the assessment: the claim description is redacted before it is stored or sent to the model
    description = f"I am {EMAIL}, phone {PHONE}, aadhaar {AADHAAR}. My car hit a divider."
    assert request_assessment(env, assessment_request(sub["id"], description=description)).status_code == 202
    assessor_request = foundry.requests[-1]
    assert assessor_request["messages"][0]["content"].startswith("You advise")
    assert all(s not in json.dumps(assessor_request) for s in SECRETS)
    assert "[EMAIL]" in json.dumps(assessor_request)

    assessment = env.client.get(f"/rag/claim-assessments/{CLAIM_ID}", headers=ADMIN).json()
    assert assessment["state"] == "READY"
    assert assessment["summary"] == "Contact [PHONE] for details."  # the model's echo is redacted before it is stored
    assert assessment["reasons"][0]["finding"] == "See [PAN]."

    # nowhere else: not in the audit event, the API bodies, the SQLite rows, the logs
    with sqlite3.connect(env.settings.rag_database_path) as conn:
        tables = ("claim_submissions", "claim_documents", "claim_assessments", "claim_checklists")
        stored = [conn.execute(f"SELECT * FROM {t}").fetchall() for t in tables]
    everything = json.dumps([foundry.requests, env.notify.events, view, assessment, stored], default=str) + caplog.text
    assert all(s not in everything for s in SECRETS)
    assert [e["data"] for e in env.notify.events if e["event_type"] == "CLAIM_ASSESSED"] == [
        {"verdict": "NEEDS_REVIEW", "assessor": "foundry", "wording_version": 2,
         "warnings": ["MISSING_DOCUMENTS"], "missing_documents": 4},
    ]  # fmt: skip
