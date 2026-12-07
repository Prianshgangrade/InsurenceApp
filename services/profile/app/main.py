"""App factory. `create_app()` wires settings, the SQLite store, the PII crypto, the Notify client and the clock.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8007)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

import httpx
from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.api import health, profile
from app.clients.notify import NotifyClient
from app.config import Settings
from app.domain.crypto import PiiCrypto
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.store import Store

log = logging.getLogger("profile")


def create_app(
    settings: Settings | None = None,
    notify_transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] = utc_now,
) -> FastAPI:
    settings = settings or Settings()  # raises when PII_ENCRYPTION_KEY is missing or invalid: the service won't start
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    store = Store(settings.profile_database_path)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        try:
            store.bootstrap()
        except Exception:  # not fatal: /health reports DOWN until the store is reachable
            log.exception("could not bootstrap the store")
        yield
        app.state.notify.close()

    app = FastAPI(
        title="Profile service", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )
    app.state.settings = settings
    app.state.clock = clock
    app.state.service = SERVICE_NAME
    app.state.store = store
    app.state.crypto = PiiCrypto(settings.pii_encryption_key)
    app.state.notify = NotifyClient(settings.notify_service_url, settings.internal_api_key, notify_transport)

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, profile):
        app.include_router(module.router)
    return app
