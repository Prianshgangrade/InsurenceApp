"""GET /health - unauthenticated; 200 when Redis answers, 503 (status DOWN) otherwise (02 §0.1)."""

import asyncio

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import SERVICE_NAME, VERSION
from app.domain.timeutil import to_iso

router = APIRouter()
PING_TIMEOUT_SECONDS = 1.0  # well inside the gateway's 2 s per-service health budget (01 §4)


@router.get("/health", include_in_schema=False)
async def health(request: Request) -> JSONResponse:
    try:
        redis_up = await asyncio.wait_for(request.app.state.repo.ping(), timeout=PING_TIMEOUT_SECONDS)
    except Exception:
        redis_up = False
    body = {
        "service": SERVICE_NAME,
        "status": "UP" if redis_up else "DOWN",
        "version": VERSION,
        "time": to_iso(request.app.state.clock()),
        "checks": {"redis": "UP" if redis_up else "DOWN"},
    }
    return JSONResponse(body, status_code=200 if redis_up else 503)
