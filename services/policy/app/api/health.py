"""GET /health - unauthenticated; 200 when PostgreSQL answers, 503 (status DOWN) otherwise (02 §0.1)."""

import asyncio
import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app import SERVICE_NAME, VERSION
from app.domain.timeutil import to_iso

router = APIRouter()
log = logging.getLogger("policy")
PING_TIMEOUT_S = 3.0


@router.get("/health", include_in_schema=False)
async def health(request: Request) -> JSONResponse:
    repo = request.app.state.repo
    try:
        db_up = bool(await asyncio.wait_for(run_in_threadpool(repo.ping), timeout=PING_TIMEOUT_S))
    except Exception:
        db_up = False
    if db_up and not request.app.state.bootstrapped:  # Postgres was down at startup: finish bootstrapping now
        try:
            await run_in_threadpool(repo.bootstrap)
            request.app.state.bootstrapped = True
        except Exception:
            log.exception("schema bootstrap failed")
            db_up = False
    body = {
        "service": SERVICE_NAME,
        "status": "UP" if db_up else "DOWN",
        "version": VERSION,
        "time": to_iso(request.app.state.clock()),
        "checks": {"postgres": "UP" if db_up else "DOWN"},
    }
    return JSONResponse(body, status_code=200 if db_up else 503)
