"""Uniform error shape (CLAUDE.md): {"error": {"code": "UPPER_SNAKE", "message": "...", "details"?: [...]}}.

`details` is only ever present on VALIDATION_ERROR. FastAPI/Starlette default bodies are overridden so no other
shape leaks out (02 §0.2).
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


def error_body(code: str, message: str, details: list[dict[str, str]] | None = None) -> dict[str, Any]:
    body: dict[str, Any] = {"error": {"code": code, "message": message}}
    if details:
        body["error"]["details"] = details
    return body


def error_response(
    status_code: int, code: str, message: str, details: list[dict[str, str]] | None = None
) -> JSONResponse:
    return JSONResponse(error_body(code, message, details), status_code=status_code)


def validation_error(field: str, issue: str) -> ApiError:
    return ApiError(422, "VALIDATION_ERROR", "Request validation failed", [{"field": field, "issue": issue}])


_ISSUES = {"missing": "required", "extra_forbidden": "unknown field"}


def _details(exc: RequestValidationError) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for err in exc.errors():
        loc = [str(p) for p in err.get("loc", ()) if p not in ("body", "query", "path", "header")]
        out.append(
            {"field": ".".join(loc) or "body", "issue": _ISSUES.get(err.get("type", ""), err.get("msg", "invalid"))}
        )
    return out or [{"field": "body", "issue": "invalid"}]


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError) -> JSONResponse:
        return error_response(exc.status_code, exc.code, exc.message, exc.details)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        if any(e.get("type") == "json_invalid" for e in exc.errors()):
            return error_response(400, "BAD_REQUEST", "Malformed JSON body")
        return error_response(422, "VALIDATION_ERROR", "Request validation failed", _details(exc))

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        if exc.status_code in (404, 405):  # no such route / method: the catalog only has NOT_FOUND
            return error_response(404, "NOT_FOUND", "Route not found")
        if 400 <= exc.status_code < 500:
            return error_response(exc.status_code, "BAD_REQUEST", str(exc.detail))
        return error_response(500, "INTERNAL_ERROR", "Internal server error")
