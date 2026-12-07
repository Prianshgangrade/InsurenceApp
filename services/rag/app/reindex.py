"""`python -m app.reindex` - re-embed every stored chunk with the CURRENT embedder (e.g. after switching from the local
hashing stand-in to a Foundry embedding deployment). Chunk text is unchanged; only vectors and `embedding_model`."""

import os

from app.config import Settings
from app.domain.embedders import Embedder
from app.main import build_embedder
from app.repo.store import Store


def reindex(store: Store, embedder: Embedder) -> int:
    rows = store.chunk_texts()
    vectors = embedder.embed_many([text for _, text in rows])
    store.set_vectors({chunk_id: vec for (chunk_id, _), vec in zip(rows, vectors, strict=True)}, embedder.name)
    return len(rows)


if __name__ == "__main__":
    settings = Settings(internal_api_key=os.environ.get("INTERNAL_API_KEY", "cli"))
    active = build_embedder(settings)
    print(f"re-embedded {reindex(Store(settings.rag_database_path), active)} chunks with {active.name}")
