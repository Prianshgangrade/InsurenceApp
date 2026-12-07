"""Request-scoped dependencies: repository, clock, peers, caller identity and RBAC (04 §5).

Role dependencies are declared FIRST in every route signature so 403 wins over 400/422 (02 §0 check order).
"""

import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal

from fastapi import Depends, Request

from app.clients.peers import Peers
from app.errors import ApiError
from app.repo.base import Repository

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
_UUID_RE = re.compile(UUID_PATTERN)


@dataclass(frozen=True)
class CurrentUser:
    id: str
    role: Literal["CLIENT", "ADMIN"]

    @property
    def is_admin(self) -> bool:
        return self.role == "ADMIN"


def get_repo(request: Request) -> Repository:
    return request.app.state.repo


def get_clock(request: Request) -> Callable[[], datetime]:
    return request.app.state.clock


def get_peers(request: Request) -> Peers:
    return request.app.state.peers


def get_request_id(request: Request) -> str:
    return request.state.request_id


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


def require_client(user: Annotated[CurrentUser, Depends(current_user)]) -> CurrentUser:
    if user.role != "CLIENT":
        raise ApiError(403, "FORBIDDEN", "CLIENT role required")
    return user


Repo = Annotated[Repository, Depends(get_repo)]
Clock = Annotated[Callable[[], datetime], Depends(get_clock)]
PeersDep = Annotated[Peers, Depends(get_peers)]
RequestId = Annotated[str, Depends(get_request_id)]
User = Annotated[CurrentUser, Depends(current_user)]
AdminUser = Annotated[CurrentUser, Depends(require_admin)]
ClientUser = Annotated[CurrentUser, Depends(require_client)]
