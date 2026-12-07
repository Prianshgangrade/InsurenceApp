"""Plain data carriers shared by the pipeline and the store."""

from dataclasses import dataclass, field


@dataclass(frozen=True)
class StoredChunk:
    id: str
    document_id: str
    doc_id: str
    doc_type: str
    title: str
    policy_plan_id: str | None
    version: int
    effective_date: str
    visibility_role: str
    owner_user_id: str | None
    section: str
    ord: int
    text: str
    tokens: list[str] = field(repr=False)
    vector: list[float] = field(repr=False)


@dataclass(frozen=True)
class Scope:
    """What the caller may see (04 §6.2). Resolved from X-User-Id / X-User-Role BEFORE any retrieval."""

    role: str
    user_id: str
    today: str  # YYYY-MM-DD, UTC
    plan: str | None = None


@dataclass(frozen=True)
class Scored:
    chunk: StoredChunk
    score: float  # reranker score, 0..1


@dataclass(frozen=True)
class Generated:
    answer: str
    citation_ids: list[str]
