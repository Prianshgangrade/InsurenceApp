"""`python -m app.seed` - load the sample knowledge base (seed_docs/) into the store and the blob container.
Idempotent: a document version that is already stored is skipped. Uses the same path as POST /rag/documents.

`python -m app.seed --refresh` also replaces the stored content of a seeded version when its seed file has changed
(only the (doc_id, version) pairs in manifest.json are touched; every other document is left alone)."""

import argparse
import json
import os
from pathlib import Path
from typing import Any

from app.config import Settings
from app.domain.chunker import chunk_document
from app.domain.embedders import Embedder, HashEmbedder
from app.domain.timeutil import to_iso, utc_now
from app.ingestion import ingest_document
from app.main import build_blob_store, build_embedder
from app.repo.blobs import BlobStore, LocalBlobStore
from app.repo.store import Store

SEED_DIR = Path(__file__).resolve().parent.parent / "seed_docs"


def _ingest(
    store: Store, blobs: BlobStore, embedder: Embedder, entry: dict[str, Any], content: str, replace: bool = False
) -> None:
    ingest_document(
        store,
        blobs,
        embedder,
        doc_id=entry["doc_id"],
        doc_type=entry["doc_type"],
        title=entry["title"],
        policy_plan_id=entry["policy_plan_id"],
        version=entry["version"],
        effective_date=entry["effective_date"],
        visibility_role=entry["visibility_role"],
        owner_user_id=entry["owner_user_id"],
        content=content,
        blob_name=None,
        created_at=to_iso(utc_now()),
        replace=replace,
    )


def seed(
    store: Store, blobs: BlobStore | None = None, embedder: Embedder | None = None, seed_dir: Path = SEED_DIR
) -> tuple[int, int]:
    """Returns (added, skipped)."""
    store.bootstrap()
    blobs = blobs or LocalBlobStore("./blobs")
    blobs.bootstrap()
    embedder = embedder or HashEmbedder()
    added = skipped = 0
    for entry in json.loads((seed_dir / "manifest.json").read_text(encoding="utf-8")):
        latest = store.max_version(entry["doc_id"])
        if latest is not None and latest >= entry["version"]:
            skipped += 1
            continue
        _ingest(store, blobs, embedder, entry, (seed_dir / entry["file"]).read_text(encoding="utf-8"))
        added += 1
    return added, skipped


def reseed(
    store: Store, blobs: BlobStore | None = None, embedder: Embedder | None = None, seed_dir: Path = SEED_DIR
) -> tuple[int, int, int]:
    """Like `seed`, but a stored manifest version whose chunks differ from its seed file is replaced.
    Returns (added, refreshed, unchanged)."""
    store.bootstrap()
    blobs = blobs or LocalBlobStore("./blobs")
    blobs.bootstrap()
    embedder = embedder or HashEmbedder()
    added = refreshed = unchanged = 0
    for entry in json.loads((seed_dir / "manifest.json").read_text(encoding="utf-8")):
        content = (seed_dir / entry["file"]).read_text(encoding="utf-8")
        stored = store.chunk_texts_for(entry["doc_id"], entry["version"])
        if stored is None:
            latest = store.max_version(entry["doc_id"])
            # a version older than one already stored cannot be added through the normal path: replace-insert it
            _ingest(store, blobs, embedder, entry, content, replace=latest is not None)
            added += 1
        elif stored != [c.text for c in chunk_document(entry["title"], content)]:
            _ingest(store, blobs, embedder, entry, content, replace=True)
            refreshed += 1
        else:
            unchanged += 1
    return added, refreshed, unchanged


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Load the sample knowledge base.")
    parser.add_argument("--refresh", action="store_true", help="replace seeded versions whose seed file has changed")
    args = parser.parse_args()
    settings = Settings(internal_api_key=os.environ.get("INTERNAL_API_KEY", "cli"))
    blob_store, active_embedder = build_blob_store(settings), build_embedder(settings)
    seed_store = Store(settings.rag_database_path)
    where = f"{settings.rag_database_path} (blobs: {blob_store.kind}, embeddings: {active_embedder.name})"
    if args.refresh:
        n_added, n_refreshed, n_unchanged = reseed(seed_store, blob_store, active_embedder)
        print(f"seeded {where}: {n_added} added, {n_refreshed} refreshed, {n_unchanged} unchanged")
    else:
        n_added, n_skipped = seed(seed_store, blob_store, active_embedder)
        print(f"seeded {where}: {n_added} added, {n_skipped} already present")
