"""Request pipeline shared by every route (outermost first):

1. X-Request-Id: keep a sane incoming id, else generate a UUID; echoed on EVERY response and logged (CLAUDE.md).
2. X-Internal-Key guard: every route except GET /health needs X-Internal-Key == INTERNAL_API_KEY, else 401
   UNAUTHENTICATED - including unknown paths, so route existence is not leaked (CLAUDE.md "Security & RBAC").
3. Content-Type guard: a request body must be application/json, else 400 BAD_REQUEST (02 §0.2); the claim-document
   upload (a raw file) is the only exception.
4. Catch-all: an unhandled exception becomes 500 INTERNAL_ERROR in the uniform shape (no stack trace in the body).
"""

import hmac
import logging
import re
import time
import uuid
from collections.abc import Awaitable, Callable

from fastapi import FastAPI, Request, Response

from app.errors import error_response

log = logging.getLogger("rag")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_BODY_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
# The one route whose body is a raw file (02 §8.1), not JSON.
_UPLOAD_PATH = re.compile(r"^/rag/claim-submissions/[^/]+/documents/[^/]+$")


def _has_body(request: Request) -> bool:
    length = request.headers.get("content-length")
    return (length is not None and length != "0") or "transfer-encoding" in request.headers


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
    is_upload = request.method == "PUT" and _UPLOAD_PATH.match(request.url.path) is not None
    if request.method in _BODY_METHODS and _has_body(request) and not is_upload:
        content_type = request.headers.get("content-type", "")
        if not content_type.lower().startswith("application/json"):
            return error_response(400, "BAD_REQUEST", "Content-Type must be application/json")
    return await call_next(request)
