"""Hybrid retrieval + fusion + rerank (04 §6.3). Pure functions over already scope-filtered chunks."""

import math

from app.domain.models import Scored, StoredChunk
from app.domain.text import bigrams, cosine, embed, terms

TOP_K = 20  # per index
FINAL_K = 5  # chunks handed to the generator
RRF_K = 60
BM25_K1 = 1.5
BM25_B = 0.75


def dense_rank(qvec: list[float], chunks: list[StoredChunk]) -> list[tuple[str, float]]:
    # only chunks embedded by the same model (same vector length) are comparable; the rest still match via BM25
    scored = [(c.id, cosine(qvec, c.vector)) for c in chunks if len(c.vector) == len(qvec)]
    return sorted((s for s in scored if s[1] > 0), key=lambda s: (-s[1], s[0]))[:TOP_K]


def bm25_rank(query_terms: list[str], chunks: list[StoredChunk]) -> list[tuple[str, float]]:
    if not chunks or not query_terms:
        return []
    n = len(chunks)
    avgdl = sum(len(c.tokens) for c in chunks) / n or 1.0
    unique = set(query_terms)
    df = {t: sum(1 for c in chunks if t in set(c.tokens)) for t in unique}
    out: list[tuple[str, float]] = []
    for c in chunks:
        score = 0.0
        for t in unique:
            tf = c.tokens.count(t)
            if not tf:
                continue
            idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
            score += idf * tf * (BM25_K1 + 1) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * len(c.tokens) / avgdl))
        if score > 0:
            out.append((c.id, score))
    return sorted(out, key=lambda s: (-s[1], s[0]))[:TOP_K]


def rrf(*rankings: list[tuple[str, float]]) -> list[str]:
    """Reciprocal Rank Fusion: score = sum 1/(60 + rank). Returns chunk ids, best first."""
    fused: dict[str, float] = {}
    for ranking in rankings:
        for rank, (chunk_id, _) in enumerate(ranking, start=1):
            fused[chunk_id] = fused.get(chunk_id, 0.0) + 1.0 / (RRF_K + rank)
    return [cid for cid, _ in sorted(fused.items(), key=lambda kv: (-kv[1], kv[0]))]


def rerank_score(query_terms: list[str], chunk: StoredChunk, dense_cosine: float) -> float:
    """Deterministic stand-in for a cross-encoder, in [0,1]: 0.6 term coverage + 0.25 bigram coverage + 0.15 cosine."""
    q = set(query_terms)
    if not q:
        return 0.0
    coverage = len(q & set(chunk.tokens)) / len(q)
    qb = set(bigrams(query_terms))
    bigram_cov = len(qb & set(bigrams(chunk.tokens))) / len(qb) if qb else coverage
    return round(0.6 * coverage + 0.25 * bigram_cov + 0.15 * max(0.0, min(1.0, dense_cosine)), 3)


def retrieve(question: str, chunks: list[StoredChunk], qvec: list[float] | None = None) -> list[Scored]:
    """dense top-20 + BM25 top-20 -> RRF -> rerank -> best 5 (ties by chunk id). `qvec` = the question's embedding
    from the active embedder (default: the local hashing stand-in)."""
    query_terms = terms(question)
    qvec = qvec if qvec is not None else embed(question)
    by_id = {c.id: c for c in chunks}
    dense = dense_rank(qvec, chunks)
    cos = dict(dense)
    fused = rrf(dense, bm25_rank(query_terms, chunks))[:TOP_K]
    scored = [Scored(by_id[cid], rerank_score(query_terms, by_id[cid], cos.get(cid, 0.0))) for cid in fused]
    scored.sort(key=lambda s: (-s.score, s.chunk.id))
    return scored[:FINAL_K]
