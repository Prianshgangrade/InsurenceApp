"""Write path + document list (02 §8): ADMIN only."""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.deps import Clock, CurrentUser, StoreDep, require_admin
from app.domain.timeutil import to_iso
from app.errors import validation_error
from app.ingestion import ingest_document
from app.schemas import DocType, DocumentIn, ProductType

router = APIRouter()


@router.post("/rag/documents", status_code=201)
def add_document(
    body: DocumentIn,
    request: Request,
    store: StoreDep,
    clock: Clock,
    _: Annotated[CurrentUser, Depends(require_admin)],
) -> JSONResponse:
    if (body.visibility_role == "OWNER") != (body.owner_user_id is not None):
        raise validation_error("owner_user_id", "required iff visibility_role is OWNER, otherwise must be null")
    document = ingest_document(
        store,
        request.app.state.blobs,
        request.app.state.embedder,
        doc_id=body.doc_id or str(uuid.uuid4()),
        doc_type=body.doc_type,
        title=body.title,
        policy_plan_id=body.policy_plan_id,
        version=body.version,
        effective_date=body.effective_date,
        visibility_role=body.visibility_role,
        owner_user_id=body.owner_user_id,
        content=body.content,
        blob_name=body.blob_name,
        created_at=to_iso(clock()),
    )
    return JSONResponse(document, status_code=201)


@router.get("/rag/documents")
def list_documents(
    store: StoreDep,
    _: Annotated[CurrentUser, Depends(require_admin)],
    doc_type: DocType | None = None,
    policy_plan_id: ProductType | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    items, total = store.list_documents(doc_type, policy_plan_id, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total}
