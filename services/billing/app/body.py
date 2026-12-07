"""JSON request bodies parsed as a dependency, so that for every route the 02 §0 check order holds:
401 (middleware) -> 403 (role dependency, declared first) -> 400 (content type / malformed JSON) -> 422 (schema).

FastAPI's native body parsing runs before dependencies, which would let a malformed body answer 400 to a caller
whose role should have been rejected with 403.
"""

import json
from collections.abc import Awaitable, Callable
from typing import Any

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError

from app.errors import ApiError


async def _raw_json(request: Request) -> tuple[bool, Any]:
    """-> (present, parsed). Empty body -> (False, None)."""
    raw = await request.body()
    if not raw.strip():
        return False, None
    content_type = request.headers.get("content-type", "")
    if not content_type.lower().startswith("application/json"):
        raise ApiError(400, "BAD_REQUEST", "Content-Type must be application/json")
    try:
        return True, json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise ApiError(400, "BAD_REQUEST", "Malformed JSON body") from None


def _validate[M: BaseModel](model: type[M], data: Any) -> M:
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        # Re-raise through the shared handler so `details` are built exactly like query/path errors.
        raise RequestValidationError([{**e, "loc": ("body", *e["loc"])} for e in exc.errors()]) from None


def json_body[M: BaseModel](model: type[M]) -> Callable[[Request], Awaitable[M]]:
    """Required JSON object body validated against `model` (strict, unknown fields -> 422)."""

    async def dependency(request: Request) -> M:
        present, data = await _raw_json(request)
        if not present:
            raise RequestValidationError([{"type": "missing", "loc": ("body",), "msg": "Field required"}])
        return _validate(model, data)

    return dependency


def optional_json_body[M: BaseModel](model: type[M]) -> Callable[[Request], Awaitable[M]]:
    """Empty body or a JSON body validated against `model` (e.g. disburse accepts nothing or `{}`)."""

    async def dependency(request: Request) -> M:
        present, data = await _raw_json(request)
        return _validate(model, data if present else {})

    return dependency
