"""Request-scoped dependencies: repository, peers, clock, caller identity, RBAC (04 §5) and JSON body parsing.

Check order (02 §0): 401 (middleware / identity) -> 403 (role) -> 400 (malformed JSON / content type) -> 422 (schema)
-> 404 -> 409 -> 422 (business) -> 502/504. FastAPI parses declared Body params BEFORE running dependencies, so
bodies are NOT declared as Body params: `json_body(guard)` reads and parses the body inside a dependency that
itself depends on the role guard, which guarantees 403 wins over 400/422.
"""

import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import Depends, Request

from app.clients.peers import Peers
from app.errors import ApiError
from app.repo.base import Repository

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
_UUID_RE = re.compile(UUID_PATTERN)
EMPTY = object()  # sentinel: request had no body at all


@dataclass(frozen=True)
class CurrentUser:
    id: str
    role: Literal["CLIENT", "ADMIN"]

    @property
    def is_admin(self) -> bool:
        return self.role == "ADMIN"

    def can_see(self, row: dict[str, Any]) -> bool:
        """04 §5: ADMIN sees all; CLIENT only rows with owner_user_id == X-User-Id."""
        return self.is_admin or row["owner_user_id"] == self.id


def get_repo(request: Request) -> Repository:
    return request.app.state.repo


def get_peers(request: Request) -> Peers:
    return request.app.state.peers


def get_clock(request: Request) -> Callable[[], datetime]:
    return request.app.state.clock


def request_id(request: Request) -> str:
    return request.state.request_id


def current_user(request: Request) -> CurrentUser:
    """Identity injected by the gateway (X-User-Id / X-User-Role). Missing or malformed -> 401 UNAUTHENTICATED."""
    user_id = request.headers.get("x-user-id", "")
    role = request.headers.get("x-user-role", "")
    if not _UUID_RE.match(user_id) or role not in ("CLIENT", "ADMIN"):
        raise ApiError(401, "UNAUTHENTICATED", "Missing or invalid user identity")
    return CurrentUser(id=user_id, role=role)  # type: ignore[arg-type]


def require_client(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    """Separation of duties (04 §5): only CLIENTs create quotes and buy policies."""
    if user.role != "CLIENT":
        raise ApiError(403, "FORBIDDEN", "CLIENT role required")
    return user


def require_admin(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    if user.role != "ADMIN":
        raise ApiError(403, "FORBIDDEN", "ADMIN role required")
    return user


def _no_guard() -> None:
    return None


async def read_json(request: Request) -> Any:
    """Parsed JSON body, or EMPTY when there is none. Non-JSON content type / malformed JSON -> 400 BAD_REQUEST."""
    raw = await request.body()
    if not raw:
        return EMPTY
    content_type = request.headers.get("content-type", "")
    if not content_type.lower().startswith("application/json"):
        raise ApiError(400, "BAD_REQUEST", "Content-Type must be application/json")

    def _reject_constant(name: str) -> Any:
        raise ValueError(f"invalid JSON constant {name}")

    try:
        return json.loads(raw, parse_constant=_reject_constant)
    except (ValueError, UnicodeDecodeError):
        raise ApiError(400, "BAD_REQUEST", "Malformed JSON body") from None


def json_body(guard: Callable[..., Any] = _no_guard) -> Callable[..., Awaitable[Any]]:
    """Dependency factory: run `guard` (role check) first, then read + parse the body."""

    async def dependency(request: Request, _: Annotated[Any, Depends(guard)]) -> Any:
        return await read_json(request)

    return dependency


Repo = Annotated[Repository, Depends(get_repo)]
PeersDep = Annotated[Peers, Depends(get_peers)]
Clock = Annotated[Callable[[], datetime], Depends(get_clock)]
RequestId = Annotated[str, Depends(request_id)]
User = Annotated[CurrentUser, Depends(current_user)]
ClientUser = Annotated[CurrentUser, Depends(require_client)]
AdminUser = Annotated[CurrentUser, Depends(require_admin)]
