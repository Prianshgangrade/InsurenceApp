"""App factory. `create_app()` wires settings, the storage port, the peer clients, the clock and the shared pipeline.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8001)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

from fastapi import FastAPI
from starlette.concurrency import run_in_threadpool

from app import SERVICE_NAME, VERSION
from app.api import health, internal, plans, policies, quotes
from app.clients.peers import Peers
from app.config import Settings
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.base import Repository

log = logging.getLogger("policy")


def create_app(
    settings: Settings | None = None,
    repo: Repository | None = None,
    peers: Peers | None = None,
    clock: Callable[[], datetime] = utc_now,
) -> FastAPI:
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        owns_repo = repo is None
        if owns_repo:
            from app.repo.postgres import PostgresRepository

            app.state.repo = PostgresRepository.from_url(settings.policy_database_url)
        try:
            await run_in_threadpool(app.state.repo.bootstrap)
            app.state.bootstrapped = True
        except Exception as exc:  # DB down at startup is not fatal: /health reports DOWN and retries the bootstrap
            log.warning("schema bootstrap deferred (database unreachable?): %s", type(exc).__name__)
        yield
        if owns_repo:
            app.state.repo.close()
        app.state.peers.close()

    app = FastAPI(
        title="Policy service",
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
    app.state.peers = peers or Peers.from_settings(settings)
    if repo is not None:
        app.state.repo = repo

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, quotes, policies, plans, internal):
        app.include_router(module.router)
    return app
