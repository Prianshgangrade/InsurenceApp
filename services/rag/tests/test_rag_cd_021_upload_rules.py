"""RAG-021: upload validation and its order (02 §8.1): 401 -> 403 -> 422 (filename, empty, size, type by magic bytes)
-> 404 (submission / requirement) -> 409 (submission already used)."""

from app.domain.docfile import MAX_FILE_BYTES
from tests.cd_support import PNG, make_pdf, start_submission, upload
from tests.conftest import ADMIN, ALICE, BOB, CLAIM_ID, INTERNAL

CODE = "photo-id-of-the-policy-holder"
UNKNOWN_SUBMISSION = "55555555-5555-4555-8555-555555555555"
PDF = make_pdf("Government photo ID of the policy holder issued in India")


def _error(response):
    return response.status_code, response.json()["error"]["code"]


def test_RAG_021_uploads_are_validated_in_the_contracted_order(seeded):
    sid = start_submission(seeded)["id"]

    # 422 on the query and the file itself, all BEFORE the 404 for an unknown submission
    missing = upload(seeded, UNKNOWN_SUBMISSION, CODE, PDF, filename=None)
    assert _error(missing) == (422, "VALIDATION_ERROR")
    assert missing.json()["error"]["details"] == [{"field": "filename", "issue": "required, 1 to 120 characters"}]
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, PDF, filename="x" * 121)) == (422, "VALIDATION_ERROR")
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, b"")) == (422, "EMPTY_FILE")
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, PDF + b"x" * MAX_FILE_BYTES)) == (422, "FILE_TOO_LARGE")
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, b"just some text, not a PDF")) == (
        422,
        "UNSUPPORTED_FILE_TYPE",
    )
    exact = PDF + b"\n" * (MAX_FILE_BYTES - len(PDF))  # exactly at the limit is fine for the size rule
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, exact)) == (404, "NOT_FOUND")

    # the type comes from the bytes: text sent as application/pdf is refused, a PNG sent as application/pdf is a PNG
    assert _error(upload(seeded, sid, CODE, b"hello world, plain text", content_type="application/pdf")) == (
        422, "UNSUPPORTED_FILE_TYPE",
    )  # fmt: skip
    [doc] = upload(seeded, sid, CODE, PNG, filename="id.png", content_type="application/pdf").json()["documents"]
    assert doc["content_type"] == "image/png"
    assert doc["status"] == "NEEDS_ATTENTION"  # no vision model configured in this test app: an image cannot be read
    assert "vision model" in doc["analysis"]["issues"][0]

    # 404: unknown requirement code, unknown / foreign submission
    assert _error(upload(seeded, sid, "no-such-document", PDF)) == (404, "NOT_FOUND")
    assert _error(upload(seeded, UNKNOWN_SUBMISSION, CODE, PDF)) == (404, "NOT_FOUND")
    assert _error(upload(seeded, sid, CODE, PDF, headers=BOB)) == (404, "NOT_FOUND")

    # roles / key: ADMIN may not upload (403), no identity 401, no key 401
    assert _error(upload(seeded, sid, CODE, PDF, headers=ADMIN)) == (403, "FORBIDDEN")
    assert _error(upload(seeded, sid, CODE, PDF, headers=INTERNAL)) == (401, "UNAUTHENTICATED")
    no_key = seeded.client.put(f"/rag/claim-submissions/{sid}/documents/{CODE}?filename=a.pdf", content=PDF)
    assert _error(no_key) == (401, "UNAUTHENTICATED")

    # 409: once a claim has been filed with the submission it is frozen
    seeded.store.mark_submission_used(sid, CLAIM_ID)
    assert _error(upload(seeded, sid, CODE, PDF)) == (409, "SUBMISSION_ALREADY_USED")
    assert upload(seeded, sid, CODE, PDF, headers=ALICE).status_code == 409

    # reading is still allowed, and the earlier file is intact
    read = seeded.client.get(f"/rag/claim-submissions/{sid}", headers=ALICE).json()
    assert read["status"] == "USED" and read["claim_id"] == CLAIM_ID and len(read["documents"]) == 1
