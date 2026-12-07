"""App factory. `create_app()` wires settings, the SQLite store, Blob Storage, the Foundry-backed (or local) embedder
and generator, the Notify client and the clock.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8006)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

import httpx
from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.api import claim_docs, documents, health, internal, query
from app.clients.foundry import FoundryHttp
from app.clients.notify import NotifyClient
from app.clients.policy import PolicyClient
from app.clients.security import SecurityClient
from app.config import Settings
from app.domain.analyzers import DocumentAnalyzer, FoundryDocumentAnalyzer, LocalDocumentAnalyzer
from app.domain.assessors import Assessor, FoundryAssessor, NullAssessor
from app.domain.embedders import Embedder, FoundryEmbedder, HashEmbedder
from app.domain.generators import ExtractiveGenerator, FoundryGenerator, Generator
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.blobs import AzureBlobStore, BlobStore, LocalBlobStore
from app.repo.store import Store

log = logging.getLogger("rag")


def build_blob_store(settings: Settings) -> BlobStore:
    if settings.azure_storage_connection_string or settings.azure_storage_account_url:
        return AzureBlobStore.connect(
            settings.azure_storage_connection_string,
            settings.azure_storage_account_url,
            settings.azure_storage_container,
        )
    return LocalBlobStore(settings.rag_local_blob_dir)


def _foundry(settings: Settings) -> FoundryHttp | None:
    if settings.foundry_endpoint and settings.foundry_api_key:
        return FoundryHttp(settings.foundry_endpoint, settings.foundry_api_key)
    return None


def build_embedder(settings: Settings) -> Embedder:
    http = _foundry(settings)
    if http and settings.foundry_embedding_deployment:
        return FoundryEmbedder(http, settings.foundry_embedding_deployment)
    return HashEmbedder()


def build_generator(settings: Settings) -> Generator:
    http = _foundry(settings)
    if http and settings.foundry_chat_deployment:
        return FoundryGenerator(http, settings.foundry_chat_deployment)
    return ExtractiveGenerator()


def build_analyzer(settings: Settings) -> DocumentAnalyzer:
    http = _foundry(settings)
    if http and settings.foundry_chat_deployment:
        return FoundryDocumentAnalyzer(http, settings.foundry_chat_deployment)
    return LocalDocumentAnalyzer()


def build_assessor(settings: Settings) -> Assessor:
    http = _foundry(settings)
    if http and settings.foundry_chat_deployment:
        return FoundryAssessor(http, settings.foundry_chat_deployment)
    return NullAssessor()


def create_app(
    settings: Settings | None = None,
    generator: Generator | None = None,
    embedder: Embedder | None = None,
    blobs: BlobStore | None = None,
    notify_transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] = utc_now,
    analyzer: DocumentAnalyzer | None = None,
    assessor: Assessor | None = None,
    policy_transport: httpx.BaseTransport | None = None,
    security_transport: httpx.BaseTransport | None = None,
) -> FastAPI:
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    store = Store(settings.rag_database_path)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        for name, bootstrap in (("store", store.bootstrap), ("blob storage", app.state.blobs.bootstrap)):
            try:
                bootstrap()
            except Exception:  # not fatal: /health reports DOWN / ingestion answers 502 until it is reachable
                log.exception("could not bootstrap %s", name)
        yield
        app.state.notify.close()
        app.state.policy.close()
        app.state.security.close()

    app = FastAPI(
        title="RAG service", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )
    app.state.settings = settings
    app.state.clock = clock
    app.state.service = SERVICE_NAME
    app.state.store = store
    app.state.blobs = blobs or build_blob_store(settings)
    app.state.embedder = embedder or build_embedder(settings)
    app.state.generator = generator or build_generator(settings)
    app.state.notify = NotifyClient(settings.notify_service_url, settings.internal_api_key, notify_transport)
    app.state.analyzer = analyzer or build_analyzer(settings)
    app.state.assessor = assessor or build_assessor(settings)
    app.state.policy = PolicyClient(settings.policy_service_url, settings.internal_api_key, policy_transport)
    app.state.security = SecurityClient(settings.security_service_url, settings.internal_api_key, security_transport)

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, documents, query, claim_docs, internal):
        app.include_router(module.router)
    return app
