"""The read path end to end (04 §6.2-6.6): scope -> retrieve -> confidence gate -> generate -> verify."""

import uuid
from dataclasses import dataclass, field
from typing import Any

from app.domain.embedders import Embedder
from app.domain.generators import Generator
from app.domain.models import Scope
from app.domain.retrieval import retrieve
from app.domain.verifier import verify_citations
from app.repo.store import Store


@dataclass
class Outcome:
    query_id: str
    status: str  # ANSWERED | ESCALATED
    answer: str | None = None
    citations: list[dict[str, Any]] = field(default_factory=list)
    confidence: float = 0.0
    escalation_reason: str | None = None
    generator: str | None = None
    doc_ids: list[str] = field(default_factory=list)

    def body(self) -> dict[str, Any]:
        """The RagAnswer of 02 §8."""
        return {
            "query_id": self.query_id,
            "status": self.status,
            "answer": self.answer,
            "citations": self.citations,
            "confidence": self.confidence,
            "escalation_reason": self.escalation_reason,
            "generator": self.generator,
        }


def run_query(
    store: Store,
    generator: Generator,
    embedder: Embedder,
    scope: Scope,
    question: str,
    threshold: float,
    request_id: str,
) -> Outcome:
    query_id = str(uuid.uuid4())

    def escalate(reason: str, confidence: float, doc_ids: list[str]) -> Outcome:
        return Outcome(query_id, "ESCALATED", None, [], round(confidence, 3), reason, None, doc_ids)

    allowed = store.scoped_chunks(scope)  # the scope filter runs BEFORE retrieval
    if not allowed:
        return escalate("NO_ALLOWED_CONTEXT", 0.0, [])
    top = retrieve(question, allowed, embedder.embed(question))
    doc_ids = sorted({s.chunk.doc_id for s in top})
    confidence = top[0].score if top else 0.0
    if confidence < threshold:
        return escalate("LOW_CONFIDENCE", confidence, doc_ids)

    generated = generator.generate(question, top, request_id)
    by_id = {s.chunk.id: s.chunk for s in top}
    valid = verify_citations(generated.citation_ids, set(by_id))
    if not valid or not generated.answer.strip():
        return escalate("CITATION_UNVERIFIED", confidence, doc_ids)
    citations = [
        {
            "chunk_id": by_id[cid].id,
            "doc_id": by_id[cid].doc_id,
            "title": by_id[cid].title,
            "version": by_id[cid].version,
            "section": by_id[cid].section,
        }
        for cid in valid
    ]
    return Outcome(
        query_id, "ANSWERED", generated.answer.strip(), citations, round(confidence, 3), None, generator.name, doc_ids
    )
