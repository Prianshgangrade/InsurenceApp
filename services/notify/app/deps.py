"""Request-scoped dependencies: repository, clock, caller identity and RBAC (04 §5)."""

import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal

from fastapi import Depends, Request

from app.errors import ApiError
from app.repo.base import Repository

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
_UUID_RE = re.compile(UUID_PATTERN)


@dataclass(frozen=True)
class CurrentUser:
    id: str
    role: Literal["CLIENT", "ADMIN"]


def get_repo(request: Request) -> Repository:
    return request.app.state.repo


def get_clock(request: Request) -> Callable[[], datetime]:
    return request.app.state.clock


def current_user(request: Request) -> CurrentUser:
    """Identity injected by the gateway (X-User-Id / X-User-Role). Missing or malformed -> 401 UNAUTHENTICATED."""
    user_id = request.headers.get("x-user-id", "")
    role = request.headers.get("x-user-role", "")
    if not _UUID_RE.match(user_id) or role not in ("CLIENT", "ADMIN"):
        raise ApiError(401, "UNAUTHENTICATED", "Missing or invalid user identity")
    return CurrentUser(id=user_id, role=role)  # type: ignore[arg-type]


def require_admin(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    if user.role != "ADMIN":
        raise ApiError(403, "FORBIDDEN", "ADMIN role required")
    return user


Repo = Annotated[Repository, Depends(get_repo)]
Clock = Annotated[Callable[[], datetime], Depends(get_clock)]
User = Annotated[CurrentUser, Depends(current_user)]
