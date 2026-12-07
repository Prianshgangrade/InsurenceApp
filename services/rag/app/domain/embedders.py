"""Dense embeddings (04 §6.1 step 3): the local hashing stand-in, or a Microsoft Foundry embedding deployment."""

import math
from typing import Protocol

from app.clients.foundry import FoundryHttp
from app.domain.text import embed as hash_embed
from app.errors import ApiError

QUERY_TIMEOUT_S = 3.0
INGEST_TIMEOUT_S = 20.0
BATCH = 16


class Embedder(Protocol):
    name: str  # stored per document as `embedding_model`

    def embed(self, text: str, *, timeout: float = QUERY_TIMEOUT_S) -> list[float]: ...
    def embed_many(self, texts: list[str], *, timeout: float = INGEST_TIMEOUT_S) -> list[list[float]]: ...


class HashEmbedder:
    name = "hash-256"

    def embed(self, text: str, *, timeout: float = QUERY_TIMEOUT_S) -> list[float]:
        return hash_embed(text)

    def embed_many(self, texts: list[str], *, timeout: float = INGEST_TIMEOUT_S) -> list[list[float]]:
        return [hash_embed(t) for t in texts]


class FoundryEmbedder:
    def __init__(self, http: FoundryHttp, deployment: str):
        self._http = http
        self._deployment = deployment
        self.name = f"foundry:{deployment}"

    def embed(self, text: str, *, timeout: float = QUERY_TIMEOUT_S) -> list[float]:
        return self.embed_many([text], timeout=timeout)[0]

    def embed_many(self, texts: list[str], *, timeout: float = INGEST_TIMEOUT_S) -> list[list[float]]:
        out: list[list[float]] = []
        for start in range(0, len(texts), BATCH):
            batch = texts[start : start + BATCH]
            data = self._http.post("/embeddings", {"model": self._deployment, "input": batch}, timeout)
            out.extend(_vectors(data, len(batch)))
        return out


def _vectors(data: dict, expected: int) -> list[list[float]]:
    """Validate the OpenAI-style reply {data: [{index, embedding: [float...]}]} and L2-normalise each vector."""
    try:
        rows = sorted(data["data"], key=lambda r: r["index"])
        vectors = [[float(x) for x in r["embedding"]] for r in rows]
    except (KeyError, TypeError, ValueError):
        raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable") from None
    if len(vectors) != expected or any(not v for v in vectors):
        raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable")
    out = []
    for v in vectors:
        norm = math.sqrt(sum(x * x for x in v))
        out.append([x / norm for x in v] if norm else v)
    return out
