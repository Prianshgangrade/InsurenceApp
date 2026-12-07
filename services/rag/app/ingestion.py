"""Write path end to end (04 §6.1): source -> text -> chunks -> embeddings -> store. Shared by POST /rag/documents,
the seed script and nothing else, so every document takes exactly the same road."""

import logging
import uuid
from typing import Any

from app.domain.embedders import Embedder
from app.domain.ingest import DocumentTags, build_chunks
from app.domain.parsing import to_text
from app.errors import ApiError, validation_error
from app.repo.blobs import BlobNotFound, BlobStore, BlobUnavailable
from app.repo.store import Store

log = logging.getLogger("rag")


def _unavailable() -> ApiError:
    return ApiError(502, "UPSTREAM_UNAVAILABLE", "blob storage is unavailable")


def ingest_document(
    store: Store,
    blobs: BlobStore,
    embedder: Embedder,
    *,
    doc_id: str,
    doc_type: str,
    title: str,
    policy_plan_id: str | None,
    version: int,
    effective_date: str,
    visibility_role: str,
    owner_user_id: str | None,
    content: str | None,
    blob_name: str | None,
    created_at: str,
    replace: bool = False,
) -> dict[str, Any]:
    """Exactly one of `content` / `blob_name`. Returns the RagDocument of 02 §8. `replace` (only `app.seed --refresh`)
    swaps the content of an already stored version instead of requiring a new one."""
    if (content is None) == (blob_name is None):
        raise validation_error("content", "provide exactly one of content or blob_name")
    latest = store.max_version(doc_id)
    if not replace and latest is not None and version <= latest:
        raise validation_error("version", f"must be greater than the stored version {latest}")

    try:
        if blob_name is not None:
            text = to_text(blob_name, blobs.get(blob_name))
            source = blob_name
        else:
            source = f"documents/{doc_id}/v{version}.md"
            text = content or ""
            blobs.put(source, text.encode("utf-8"))  # the blob is the system of record for the source
    except BlobNotFound:
        raise validation_error("blob_name", "not found in the blob container") from None
    except BlobUnavailable:
        raise _unavailable() from None
    except ValueError as exc:
        raise validation_error("blob_name", str(exc)) from None

    tags = DocumentTags(
        id=str(uuid.uuid4()),
        doc_id=doc_id,
        doc_type=doc_type,
        title=title,
        policy_plan_id=policy_plan_id,
        version=version,
        effective_date=effective_date,
        visibility_role=visibility_role,
        owner_user_id=owner_user_id,
        blob_name=source,
        embedding_model=embedder.name,
    )
    chunks = build_chunks(tags, text, embedder)  # embedding failures surface as 502/504 (nothing stored yet)
    if not chunks:
        raise validation_error("blob_name" if blob_name else "content", "contains no text to index")
    return (store.replace_document if replace else store.add_document)(tags, created_at, chunks)
