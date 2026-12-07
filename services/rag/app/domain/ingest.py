"""Write path steps 1-3 (04 §6.1): chunk, copy the scope tags onto every chunk, embed + tokenise."""

import uuid
from dataclasses import dataclass

from app.domain.chunker import chunk_document
from app.domain.embedders import Embedder, HashEmbedder
from app.domain.models import StoredChunk
from app.domain.text import terms


@dataclass(frozen=True)
class DocumentTags:
    id: str  # this stored version
    doc_id: str  # logical document
    doc_type: str
    title: str
    policy_plan_id: str | None
    version: int
    effective_date: str
    visibility_role: str
    owner_user_id: str | None
    blob_name: str = ""  # the source file in the blob container
    embedding_model: str = "hash-256"


def build_chunks(tags: DocumentTags, content: str, embedder: Embedder | None = None) -> list[StoredChunk]:
    raw_chunks = chunk_document(tags.title, content)
    vectors = (embedder or HashEmbedder()).embed_many([raw.text for raw in raw_chunks])
    return [
        StoredChunk(
            id=str(uuid.uuid4()),
            document_id=tags.id,
            doc_id=tags.doc_id,
            doc_type=tags.doc_type,
            title=tags.title,
            policy_plan_id=tags.policy_plan_id,
            version=tags.version,
            effective_date=tags.effective_date,
            visibility_role=tags.visibility_role,
            owner_user_id=tags.owner_user_id,
            section=raw.section,
            ord=i,
            text=raw.text,
            tokens=terms(raw.text),
            vector=vectors[i],
        )
        for i, raw in enumerate(raw_chunks)
    ]
