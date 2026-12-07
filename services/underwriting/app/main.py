"""App factory. `create_app()` wires settings, the storage port, the clock and the shared pipeline.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8003)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.api import assessments, health, internal
from app.config import Settings
from app.domain.timeutil import utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.base import Repository
from app.repo.redis_store import RedisRepository


def create_app(
    settings: Settings | None = None,
    repo_factory: Callable[[], Repository] | None = None,
    clock: Callable[[], datetime] = utc_now,
) -> FastAPI:
    """`repo_factory` is called inside the running event loop (asyncio Redis connections are loop-bound).
    Default: a RedisRepository on UNDERWRITING_REDIS_URL. Redis down at startup is not fatal: /health says DOWN."""
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    factory = repo_factory or (lambda: RedisRepository.from_url(settings.underwriting_redis_url))

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.repo = factory()
        try:
            yield
        finally:
            await app.state.repo.close()

    app = FastAPI(
        title="Underwriting service",
        version=VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.settings = settings
    app.state.clock = clock
    app.state.service = SERVICE_NAME

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, internal, assessments):
        app.include_router(module.router)
    return app
