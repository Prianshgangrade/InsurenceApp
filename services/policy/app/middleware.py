"""Request pipeline shared by every route (outermost first):

1. X-Request-Id: keep a sane incoming id, else generate a UUID; stored on request.state (forwarded on every outbound
   peer call by app/clients), echoed on EVERY response and logged (CLAUDE.md).
2. X-Internal-Key guard: every route except GET /health needs X-Internal-Key == INTERNAL_API_KEY, else 401
   UNAUTHENTICATED - including unknown paths, so route existence is not leaked (CLAUDE.md "Security & RBAC").
3. Catch-all: an unhandled exception becomes 500 INTERNAL_ERROR in the uniform shape (no stack trace in the body).

Content-type and JSON parsing happen in the body dependency (app/deps.py) AFTER the role check, so the 02 §0 check
order (401 -> 403 -> 400 -> 422 -> ...) holds.
"""

import hmac
import logging
import re
import time
import uuid
from collections.abc import Awaitable, Callable

from fastapi import FastAPI, Request, Response

from app.errors import error_response

log = logging.getLogger("policy")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def install_middleware(app: FastAPI) -> None:
    @app.middleware("http")
    async def request_pipeline(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        incoming = request.headers.get("x-request-id", "")
        request_id = incoming if _REQUEST_ID_RE.match(incoming) else str(uuid.uuid4())
        request.state.request_id = request_id
        started = time.perf_counter()
        try:
            response = await _guarded(request, call_next)
        except Exception:
            log.exception("request_id=%s unhandled error on %s %s", request_id, request.method, request.url.path)
            response = error_response(500, "INTERNAL_ERROR", "Internal server error")
        response.headers["X-Request-Id"] = request_id
        log.info(
            "request_id=%s method=%s path=%s status=%s duration_ms=%.1f",
            request_id,
            request.method,
            request.url.path,
            response.status_code,
            (time.perf_counter() - started) * 1000,
        )
        return response


async def _guarded(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
    if not (request.method == "GET" and request.url.path == "/health"):
        expected = request.app.state.settings.internal_api_key
        supplied = request.headers.get("x-internal-key", "")
        if not hmac.compare_digest(supplied.encode(), expected.encode()):
            return error_response(401, "UNAUTHENTICATED", "Missing or invalid X-Internal-Key")
    return await call_next(request)
