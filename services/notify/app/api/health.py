"""GET /health - unauthenticated; 200 when MongoDB answers, 503 (status DOWN) otherwise (02 §0.1)."""

import asyncio
import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import SERVICE_NAME, VERSION
from app.domain.timeutil import to_iso

router = APIRouter()
log = logging.getLogger("notify")


@router.get("/health", include_in_schema=False)
async def health(request: Request) -> JSONResponse:
    repo = request.app.state.repo
    try:
        mongo_up = await asyncio.wait_for(repo.ping(), timeout=3)
    except Exception:
        mongo_up = False
    if mongo_up and not request.app.state.bootstrapped:  # Mongo was down at startup: finish bootstrapping now
        try:
            await repo.bootstrap()
            request.app.state.bootstrapped = True
        except Exception:
            log.exception("index bootstrap failed")
    body = {
        "service": SERVICE_NAME,
        "status": "UP" if mongo_up else "DOWN",
        "version": VERSION,
        "time": to_iso(request.app.state.clock()),
        "checks": {"mongo": "UP" if mongo_up else "DOWN"},
    }
    return JSONResponse(body, status_code=200 if mongo_up else 503)
