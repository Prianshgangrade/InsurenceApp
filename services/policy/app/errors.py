"""Uniform error shape (CLAUDE.md): {"error": {"code": "UPPER_SNAKE", "message": "...", "details"?: [...]}}.

`details` is only ever present on VALIDATION_ERROR. FastAPI/Starlette default bodies are overridden so no other
shape leaks out (02 §0.2). Peer failures are mapped per 01 §3 (see app/clients/base.py).
"""

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException


class ApiError(Exception):
    def __init__(self, status_code: int, code: str, message: str, details: list[dict[str, str]] | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details


class RelayedError(Exception):
    """A peer error that 02 says must be passed through unchanged (Underwriting 422, Billing 409
    INVOICE_ALREADY_PAID). `body` is the peer's ApiError envelope, already shape-checked by the client."""

    def __init__(self, status_code: int, body: dict[str, Any]):
        super().__init__(f"relayed peer error {status_code}")
        self.status_code = status_code
        self.body = body


def error_body(code: str, message: str, details: list[dict[str, str]] | None = None) -> dict[str, Any]:
    body: dict[str, Any] = {"error": {"code": code, "message": message}}
    if details:
        body["error"]["details"] = details
    return body


def error_response(
    status_code: int, code: str, message: str, details: list[dict[str, str]] | None = None
) -> JSONResponse:
    return JSONResponse(error_body(code, message, details), status_code=status_code)


def validation_error(details: list[dict[str, str]]) -> ApiError:
    return ApiError(422, "VALIDATION_ERROR", "Request validation failed", details)


def not_found(what: str) -> ApiError:
    return ApiError(404, "NOT_FOUND", f"{what} not found")


_ISSUES = {"missing": "required", "extra_forbidden": "unknown field"}


def pydantic_details(errors: list[Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for err in errors:
        loc = [str(p) for p in err.get("loc", ()) if p not in ("body", "query", "path", "header")]
        out.append(
            {"field": ".".join(loc) or "body", "issue": _ISSUES.get(err.get("type", ""), err.get("msg", "invalid"))}
        )
    return out or [{"field": "body", "issue": "invalid"}]


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError) -> JSONResponse:
        return error_response(exc.status_code, exc.code, exc.message, exc.details)

    @app.exception_handler(RelayedError)
    async def _relayed(_: Request, exc: RelayedError) -> JSONResponse:
        return JSONResponse(exc.body, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        if any(e.get("type") == "json_invalid" for e in exc.errors()):
            return error_response(400, "BAD_REQUEST", "Malformed JSON body")
        return error_response(
            422, "VALIDATION_ERROR", "Request validation failed", pydantic_details(list(exc.errors()))
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        if exc.status_code in (404, 405):  # no such route / method: the catalog only has NOT_FOUND
            return error_response(404, "NOT_FOUND", "Route not found")
        if 400 <= exc.status_code < 500:
            return error_response(exc.status_code, "BAD_REQUEST", str(exc.detail))
        return error_response(500, "INTERNAL_ERROR", "Internal server error")
