"""GET /health - unauthenticated; 200 when the SQLite store answers, 503 (status DOWN) otherwise (02 §0.1)."""

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import SERVICE_NAME, VERSION
from app.domain.timeutil import to_iso

router = APIRouter()


@router.get("/health", include_in_schema=False)
def health(request: Request) -> JSONResponse:
    store_up = request.app.state.store.ping()
    body = {
        "service": SERVICE_NAME,
        "status": "UP" if store_up else "DOWN",
        "version": VERSION,
        "time": to_iso(request.app.state.clock()),
        "checks": {"store": "UP" if store_up else "DOWN"},
    }
    return JSONResponse(body, status_code=200 if store_up else 503)
