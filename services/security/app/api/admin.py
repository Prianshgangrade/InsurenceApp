"""ADMIN routes (02 §10): review incidents, rank people, ban and unban. Nothing here bans automatically. The snippet
and the reasons are returned to ADMINs only and never reach logs, events, notifications or error bodies."""

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request

from app.deps import UUID_RE, Admin, Clock, StoreDep
from app.domain.standing import rank_users
from app.domain.timeutil import to_iso
from app.errors import ApiError
from app.schemas import UUID_PATTERN, BanIn, IncidentSource, UnbanIn

router = APIRouter()

_BAN_MESSAGE = "Your access to the assistant and to filing claims has been suspended. Please contact support."
_UNBAN_MESSAGE = "Your access to the assistant and to filing claims has been restored."


def _not_found(what: str) -> ApiError:
    return ApiError(404, "NOT_FOUND", f"{what} not found")


def _page(items: list[Any], total: int, page: int, page_size: int) -> dict[str, Any]:
    return {"items": items, "page": page, "page_size": page_size, "total": total}


@router.get("/security/incidents")
def list_incidents(
    store: StoreDep,
    _: Admin,
    status: Literal["OPEN", "DISMISSED"] | None = None,
    user_id: Annotated[str | None, Query(pattern=UUID_PATTERN)] = None,
    source: IncidentSource | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    items, total = store.list_incidents(status, user_id, source, page, page_size)
    return _page(items, total, page, page_size)


@router.post("/security/incidents/{incident_id}/dismiss")
def dismiss_incident(incident_id: str, store: StoreDep, clock: Clock, admin: Admin) -> dict[str, Any]:
    incident = store.dismiss_incident(incident_id, admin.id, to_iso(clock())) if UUID_RE.match(incident_id) else None
    if incident is None:
        raise _not_found("Incident")
    return incident


@router.get("/security/users")
def list_users(
    store: StoreDep,
    _: Admin,
    status: Literal["ACTIVE", "BANNED"] | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    ranked = rank_users(store.all_standings(status))
    start = (page - 1) * page_size
    return _page(ranked[start : start + page_size], len(ranked), page, page_size)


@router.get("/security/users/{user_id}")
def get_user(user_id: str, store: StoreDep, _: Admin) -> dict[str, Any]:
    standing = store.get_standing(user_id) if UUID_RE.match(user_id) else None
    if standing is None:
        raise _not_found("User")
    return {"standing": standing, "actions": store.list_actions(user_id)}


def _change(
    action: str, user_id: str, reason: str | None, request: Request, store: Any, clock: Any, admin: Any
) -> dict[str, Any]:
    outcome, standing = (
        store.change_standing(user_id, action, admin.id, reason, to_iso(clock()))
        if UUID_RE.match(user_id)
        else ("NOT_FOUND", None)
    )
    if outcome == "NOT_FOUND":
        raise _not_found("User")
    if outcome == "INVALID" or standing is None:
        raise ApiError(
            409, "INVALID_STATE_TRANSITION", "User is already banned" if action == "BAN" else "User is not banned"
        )
    banned = action == "BAN"
    request.app.state.notify.emit(  # best-effort (01 §5); no reason text, no PII
        {
            "event_type": "USER_BANNED" if banned else "USER_UNBANNED",
            "actor_user_id": admin.id,
            "actor_role": admin.role,
            "entity_type": "USER",
            "entity_id": user_id,
            "summary": "User banned from the assistant and claim filing" if banned else "User unbanned",
            "data": {"incident_count": standing["incident_count"]} if banned else {},
            "recipient_user_id": user_id,
            "notification": {
                "title": "Access suspended" if banned else "Access restored",
                "message": _BAN_MESSAGE if banned else _UNBAN_MESSAGE,
            },
        },
        request.state.request_id,
    )
    return standing


@router.post("/security/users/{user_id}/ban")
def ban_user(
    user_id: str, body: BanIn, request: Request, store: StoreDep, clock: Clock, admin: Admin
) -> dict[str, Any]:
    return _change("BAN", user_id, body.reason, request, store, clock, admin)


@router.post("/security/users/{user_id}/unban")
def unban_user(
    user_id: str, request: Request, store: StoreDep, clock: Clock, admin: Admin, body: UnbanIn | None = None
) -> dict[str, Any]:
    reason = (body.reason if body else None) or None
    return _change("UNBAN", user_id, reason, request, store, clock, admin)
