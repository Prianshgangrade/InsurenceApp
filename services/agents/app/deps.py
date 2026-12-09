"""Request-scoped dependencies: caller identity (injected by the gateway) and RBAC (04 §5)."""

import re
from dataclasses import dataclass
from typing import Annotated, Literal

from fastapi import Depends, Request

from app.errors import ApiError

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
UUID_RE = re.compile(UUID_PATTERN)


@dataclass(frozen=True)
class CurrentUser:
    id: str
    role: Literal["CLIENT", "ADMIN"]


def current_user(request: Request) -> CurrentUser:
    """X-User-Id / X-User-Role as the gateway injected them. Missing or malformed -> 401 UNAUTHENTICATED."""
    user_id = request.headers.get("x-user-id", "")
    role = request.headers.get("x-user-role", "")
    if not UUID_RE.match(user_id) or role not in ("CLIENT", "ADMIN"):
        raise ApiError(401, "UNAUTHENTICATED", "Missing or invalid user identity")
    return CurrentUser(id=user_id, role=role)  # type: ignore[arg-type]


def require_client(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    if user.role != "CLIENT":
        raise ApiError(403, "FORBIDDEN", "CLIENT role required")
    return user


def require_admin(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    if user.role != "ADMIN":
        raise ApiError(403, "FORBIDDEN", "ADMIN role required")
    return user


Client = Annotated[CurrentUser, Depends(require_client)]
Admin = Annotated[CurrentUser, Depends(require_admin)]
