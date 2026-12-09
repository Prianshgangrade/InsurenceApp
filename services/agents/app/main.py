"""App factory. `create_app()` wires settings, the SQLite store, the peers, Foundry, the agent and the update loop.

Run natively:  python -m app        (reads .env / environment; port from PORT, default 8009)
"""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime

import httpx
from fastapi import FastAPI

from app import SERVICE_NAME, VERSION
from app.admin_agents import AdminAgents
from app.agent import Agent
from app.api import admin, assistant, health, helpers, updates
from app.client_agents import ClientAgents
from app.clients.foundry import FoundryHttp
from app.clients.notify import NotifyClient
from app.clients.peers import Peers
from app.config import Settings
from app.domain.timeutil import to_iso, utc_now
from app.errors import install_error_handlers
from app.middleware import install_middleware
from app.repo.store import Store
from app.update_loop import UpdateLoop

log = logging.getLogger("agents")


def create_app(
    settings: Settings | None = None,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] = utc_now,
) -> FastAPI:
    """`transport` (tests) replaces the network for every peer and for Foundry."""
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    store = Store(settings.agents_database_path)
    peers = Peers(settings, transport)
    notify = NotifyClient(settings.notify_service_url, settings.internal_api_key, transport)
    foundry = (
        FoundryHttp(settings.foundry_endpoint, settings.foundry_api_key, transport)
        if settings.foundry_enabled
        else None
    )
    agent = Agent(store, peers, notify, foundry, settings.foundry_chat_deployment, lambda: to_iso(clock()))
    client_agents = ClientAgents(agent, lambda: clock().date())
    admin_agents = AdminAgents(agent, clock, settings.agents_copilot_enabled)
    loop = UpdateLoop(store, peers, notify, agent, settings.agents_mail_dir, clock, admin_agents.run)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        try:
            store.bootstrap()
        except Exception:  # not fatal: /health reports DOWN until the store is reachable
            log.exception("could not bootstrap the store")
        loop.start(settings.agents_poll_seconds)
        yield
        loop.stop()
        notify.close()
        peers.close()

    app = FastAPI(
        title="Agents service", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )
    app.state.settings = settings
    app.state.clock = clock
    app.state.service = SERVICE_NAME
    app.state.store = store
    app.state.agent = agent
    app.state.loop = loop
    app.state.client_agents = client_agents
    app.state.admin_agents = admin_agents

    install_error_handlers(app)
    install_middleware(app)
    for module in (health, assistant, updates, helpers, admin):
        app.include_router(module.router)
    return app
