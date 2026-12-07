"""RAG-020: uploading the required documents (02 §8.1): a text PDF is stored in the claim-documents blob folder and
analysed, a new upload replaces the old one, `complete` flips, and the file is readable by its owner and ADMIN only."""

import hashlib

from tests.cd_support import AUTO_ACCIDENT_DOCS, make_pdf, start_submission, upload, upload_all
from tests.conftest import ADMIN, ALICE, BOB

ID_CODE = "photo-id-of-the-policy-holder"
ESTIMATE = "repair-estimate-garage-letterhead"


def test_RAG_020_a_text_pdf_is_stored_analysed_replaced_and_served_to_its_owner(seeded):
    sub = start_submission(seeded)
    pdf = make_pdf(AUTO_ACCIDENT_DOCS[ID_CODE])

    view = upload(seeded, sub["id"], ID_CODE, pdf, filename="my id.pdf").json()
    assert view["id"] == sub["id"] and view["complete"] is False
    [doc] = view["documents"]
    assert (doc["requirement_code"], doc["filename"], doc["content_type"], doc["size_bytes"]) == (
        ID_CODE, "my id.pdf", "application/pdf", len(pdf),
    )  # fmt: skip
    assert doc["status"] == "ACCEPTED" and doc["uploaded_at"] == "2026-12-02T10:00:00.000Z"
    assert doc["analysis"]["readable"] is True and doc["analysis"]["matches_requirement"] is True
    assert set(doc["analysis"]) == {
        "readable", "detected_type", "matches_requirement", "document_date", "total_amount_inr", "summary", "issues",
    }  # fmt: skip

    # the raw file went to its own blob folder, named by submission / requirement / content hash
    blob = f"claim-documents/{sub['id']}/{ID_CODE}/{hashlib.sha256(pdf).hexdigest()[:16]}.pdf"
    assert seeded.blobs.get(blob) == pdf
    assert seeded.store.claim_document(sub["id"], ID_CODE)["blob_name"] == blob

    # a different file for the same requirement REPLACES the first (and is judged on its own)
    wrong = make_pdf("A restaurant menu with soup and noodles for lunch")
    replaced = upload(seeded, sub["id"], ID_CODE, wrong, filename="menu.pdf").json()
    [doc] = replaced["documents"]
    assert doc["filename"] == "menu.pdf" and doc["status"] == "NEEDS_ATTENTION"
    assert doc["analysis"]["matches_requirement"] is False and doc["analysis"]["issues"]

    # an estimate carries its date and total; once every requirement has a file the submission is complete
    final = upload_all(seeded, sub["id"])
    assert final["complete"] is True and len(final["documents"]) == 5
    assert [d["requirement_code"] for d in final["documents"]] == [r["code"] for r in final["requirements"]]
    estimate = next(d for d in final["documents"] if d["requirement_code"] == ESTIMATE)["analysis"]
    assert (estimate["total_amount_inr"], estimate["document_date"]) == (45000, "2026-11-30")
    assert all(d["status"] == "ACCEPTED" for d in final["documents"])

    # the file comes back byte for byte for the owner and ADMIN; another client gets 404
    file_url = f"/rag/claim-submissions/{sub['id']}/documents/{ESTIMATE}/file"
    for headers in (ALICE, ADMIN):
        response = seeded.client.get(file_url, headers=headers)
        assert response.status_code == 200 and response.headers["content-type"] == "application/pdf"
        assert response.content == make_pdf(AUTO_ACCIDENT_DOCS[ESTIMATE])
        assert response.headers["content-disposition"] == 'inline; filename="document.pdf"'
    assert seeded.client.get(file_url, headers=BOB).status_code == 404
    missing = f"/rag/claim-submissions/{sub['id']}/documents/no-such-document/file"
    assert seeded.client.get(missing, headers=ALICE).status_code == 404
