"""GET /health - unauthenticated; 200 when PostgreSQL answers, 503 (status DOWN) otherwise (02 §0.1).
The database ping is bounded by the 2 s connect timeout, so a dead Postgres answers DOWN quickly."""

import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import SERVICE_NAME, VERSION
from app.domain.timeutil import to_iso

router = APIRouter()
log = logging.getLogger("billing")


@router.get("/health", include_in_schema=False)
def health(request: Request) -> JSONResponse:
    state = request.app.state
    try:
        postgres_up = bool(state.repo.ping())
    except Exception:
        postgres_up = False
    if postgres_up and not state.bootstrapped:  # Postgres was down at startup: finish bootstrapping now
        try:
            state.repo.bootstrap()
            state.bootstrapped = True
        except Exception:
            log.exception("schema bootstrap failed")
    body = {
        "service": SERVICE_NAME,
        "status": "UP" if postgres_up else "DOWN",
        "version": VERSION,
        "time": to_iso(state.clock()),
        "checks": {"postgres": "UP" if postgres_up else "DOWN"},
    }
    return JSONResponse(body, status_code=200 if postgres_up else 503)
