"""App factory. `create_app()` wires settings, the storage port, the clock and the shared pipeline.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8005)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.api import audit, health, internal, notifications
from app.config import Settings
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.base import Repository
from app.repo.mongo import MongoRepository

log = logging.getLogger("notify")


def create_app(
    settings: Settings | None = None,
    repo: Repository | None = None,
    clock: Callable[[], datetime] = utc_now,
) -> FastAPI:
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        owns_repo = repo is None
        if owns_repo:  # created inside the running event loop (PyMongo async client requirement)
            app.state.repo = MongoRepository.from_url(settings.notify_mongo_url)
        try:
            await app.state.repo.bootstrap()
            app.state.bootstrapped = True
        except Exception as exc:  # Mongo down at startup is not fatal: /health reports DOWN and retries the bootstrap
            log.warning("index bootstrap deferred (database unreachable?): %s", exc)
        yield
        if owns_repo:
            await app.state.repo.close()

    app = FastAPI(
        title="Notify & Audit service",
        version=VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.settings = settings
    app.state.clock = clock
    app.state.bootstrapped = False
    app.state.service = SERVICE_NAME
    if repo is not None:
        app.state.repo = repo

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, internal, notifications, audit):
        app.include_router(module.router)
    return app
