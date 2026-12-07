"""Claim documents (02 §8.1): start a submission, upload one file per required document, read it back, and the ADMIN
read of the assessment. Handlers stay thin; the work is in app.claim_flow."""

import re
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

from app.claim_flow import (
    assessment_view,
    create_submission,
    load_submission,
    store_upload,
    submission_view,
)
from app.deps import CurrentUser, current_user, require_admin, require_client
from app.domain.docfile import MAX_FILE_BYTES, detect_type
from app.errors import ApiError, validation_error
from app.repo.blobs import BlobNotFound, BlobUnavailable
from app.schemas import SubmissionIn

router = APIRouter()
_UNSAFE_HEADER_CHARS = re.compile(r"[^A-Za-z0-9._ -]")


def _filename(raw: str | None) -> str:
    name = " ".join("".join(ch for ch in (raw or "") if ch.isprintable()).split())
    if not 1 <= len(name) <= 120:
        raise validation_error("filename", "required, 1 to 120 characters")
    return name


def _too_large() -> ApiError:
    return ApiError(422, "FILE_TOO_LARGE", f"The file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB")


@router.post("/rag/claim-submissions", status_code=201)
def start_submission(
    body: SubmissionIn, request: Request, user: Annotated[CurrentUser, Depends(require_client)]
) -> dict[str, Any]:
    return create_submission(
        request.app.state, user.id, body.policy_id, body.claim_type, body.incident_date, request.state.request_id
    )


@router.get("/rag/claim-submissions/{submission_id}")
def read_submission(
    submission_id: str, request: Request, user: Annotated[CurrentUser, Depends(current_user)]
) -> dict[str, Any]:
    state = request.app.state
    sub = load_submission(state, submission_id, user)
    return submission_view(sub, state.store.claim_documents(sub["id"]))


@router.put("/rag/claim-submissions/{submission_id}/documents/{requirement_code}")
async def upload_document(
    submission_id: str,
    requirement_code: str,
    request: Request,
    user: Annotated[CurrentUser, Depends(require_client)],
    filename: str | None = None,
) -> dict[str, Any]:
    """The body is the raw file. Order: 422 (filename, empty, size, type by magic bytes) -> 404 -> 409 (04 §6.9.3)."""
    name = _filename(filename)
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_FILE_BYTES:
        raise _too_large()  # refuse before buffering the body
    data = await request.body()
    if not data:
        raise ApiError(422, "EMPTY_FILE", "The file is empty")
    if len(data) > MAX_FILE_BYTES:
        raise _too_large()
    kind = detect_type(data)
    if kind is None:
        raise ApiError(422, "UNSUPPORTED_FILE_TYPE", "Only PDF, JPEG and PNG files are accepted")
    return await run_in_threadpool(
        store_upload,
        request.app.state,
        user,
        submission_id,
        requirement_code,
        name,
        kind[0],
        kind[1],
        data,
        request.state.request_id,
    )


@router.get("/rag/claim-submissions/{submission_id}/documents/{requirement_code}/file")
def read_document_file(
    submission_id: str,
    requirement_code: str,
    request: Request,
    user: Annotated[CurrentUser, Depends(current_user)],
) -> Response:
    state = request.app.state
    sub = load_submission(state, submission_id, user)
    doc = state.store.claim_document(sub["id"], requirement_code)
    if doc is None:
        raise ApiError(404, "NOT_FOUND", "Document not found")
    try:
        data = state.blobs.get(doc["blob_name"])
    except BlobNotFound:
        raise ApiError(404, "NOT_FOUND", "Document not found") from None
    except BlobUnavailable:
        raise ApiError(502, "UPSTREAM_UNAVAILABLE", "blob storage is unavailable") from None
    safe_name = _UNSAFE_HEADER_CHARS.sub("_", doc["filename"])
    return Response(
        data,
        media_type=doc["content_type"],
        headers={"Content-Disposition": f'inline; filename="{safe_name}"', "X-Content-Type-Options": "nosniff"},
    )


@router.get("/rag/claim-assessments/{claim_id}")
def read_assessment(claim_id: str, request: Request, _: Annotated[CurrentUser, Depends(require_admin)]) -> JSONResponse:
    state = request.app.state
    row = state.store.get_assessment(claim_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "No assessment for this claim yet")
    return JSONResponse(assessment_view(row, state.assessor.name))
