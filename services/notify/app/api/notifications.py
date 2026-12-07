"""Notifications: a user (CLIENT or ADMIN) only ever sees and touches their own (02 §6, 04 §5)."""

from typing import Annotated

from fastapi import APIRouter, Path, Query

from app.deps import UUID_PATTERN, Clock, Repo, User
from app.domain.serialize import notification_out
from app.errors import ApiError
from app.schemas import NotificationOut, NotificationPage, ReadAllResult

router = APIRouter()


@router.get("/notifications", response_model=NotificationPage)
async def list_notifications(
    user: User,
    repo: Repo,
    unread: Annotated[bool | None, Query()] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict:
    items, total, unread_count = await repo.list_notifications(user.id, unread, page, page_size)
    return {
        "items": [notification_out(d) for d in items],
        "page": page,
        "page_size": page_size,
        "total": total,
        "unread_count": unread_count,
    }


# Static path registered before the /{id} route (02 §0).
@router.post("/notifications/read-all", response_model=ReadAllResult)
async def read_all(user: User, repo: Repo, clock: Clock) -> dict:
    return {"updated": await repo.mark_all_read(user.id, clock())}


@router.post("/notifications/{notification_id}/read", response_model=NotificationOut)
async def mark_read(
    notification_id: Annotated[str, Path(pattern=UUID_PATTERN)], user: User, repo: Repo, clock: Clock
) -> dict:
    doc = await repo.mark_notification_read(user.id, notification_id, clock())
    if doc is None:  # missing or someone else's: indistinguishable on purpose (no existence leak)
        raise ApiError(404, "NOT_FOUND", "Notification not found")
    return notification_out(doc)
