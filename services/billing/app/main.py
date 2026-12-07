"""App factory. `create_app()` wires settings, the storage port, the clock, the peer clients and the shared pipeline.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8004)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

import httpx
from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.api import admin, health, internal, invoices, payouts
from app.clients.peers import Peers
from app.config import Settings
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.base import Repository
from app.repo.sql import SqlRepository

log = logging.getLogger("billing")


def create_app(
    settings: Settings | None = None,
    repo: Repository | None = None,
    clock: Callable[[], datetime] = utc_now,
    transport: httpx.BaseTransport | None = None,
) -> FastAPI:
    """`repo` / `transport` are injection points for tests (in-memory store, in-process peer fakes)."""
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        try:
            app.state.repo.bootstrap()
            app.state.bootstrapped = True
        except Exception as exc:  # Postgres down at startup is not fatal: /health reports DOWN and retries
            log.warning("schema bootstrap deferred (database unreachable?): %s", exc)
        yield
        app.state.peers.close()
        app.state.repo.close()

    app = FastAPI(
        title="Billing & Payouts service",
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
    app.state.repo = repo if repo is not None else SqlRepository.from_url(settings.billing_database_url)
    app.state.peers = Peers.build(
        policy_url=settings.policy_service_url,
        claims_url=settings.claims_service_url,
        notify_url=settings.notify_service_url,
        internal_key=settings.internal_api_key,
        transport=transport,
    )

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, internal, invoices, payouts, admin):
        app.include_router(module.router)
    return app
