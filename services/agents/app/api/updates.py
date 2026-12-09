"""Client updates, preferences (CLIENT, own) and the simulated outbox (ADMIN) (02 §11)."""

from typing import Annotated, Any

from fastapi import APIRouter, Path, Query, Request

from app.deps import UUID_PATTERN, Admin, Client
from app.domain.timeutil import to_iso
from app.errors import ApiError
from app.schemas import PreferencesIn

router = APIRouter()
Page = Annotated[int, Query(ge=1)]
PageSize = Annotated[int, Query(ge=1, le=100)]


@router.get("/agents/updates")
def list_updates(
    user: Client, request: Request, unread: Annotated[bool | None, Query()] = None, page: Page = 1,
    page_size: PageSize = 20,
) -> dict[str, Any]:  # fmt: skip
    items, total, unread_count = request.app.state.store.list_updates(user.id, unread, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total, "unread_count": unread_count}


# Static path registered before the /{id} route (02 §0).
@router.post("/agents/updates/read-all")
def read_all(user: Client, request: Request) -> dict[str, int]:
    return {"updated": request.app.state.store.mark_all_read(user.id, to_iso(request.app.state.clock()))}


@router.post("/agents/updates/{update_id}/read")
def mark_read(update_id: Annotated[str, Path(pattern=UUID_PATTERN)], user: Client, request: Request) -> dict:
    row = request.app.state.store.mark_update_read(user.id, update_id, to_iso(request.app.state.clock()))
    if row is None:
        raise ApiError(404, "NOT_FOUND", "Update not found")
    return row


@router.get("/agents/preferences")
def get_preferences(user: Client, request: Request) -> dict[str, Any]:
    return request.app.state.store.get_preferences(user.id)


@router.put("/agents/preferences")
def put_preferences(body: PreferencesIn, user: Client, request: Request) -> dict[str, Any]:
    return request.app.state.store.set_preferences(user.id, body.email_updates, to_iso(request.app.state.clock()))


@router.get("/agents/outbox")
def outbox(
    _: Admin, request: Request,
    recipient_user_id: Annotated[str | None, Query(pattern=UUID_PATTERN)] = None,
    page: Page = 1, page_size: PageSize = 20,
) -> dict[str, Any]:  # fmt: skip
    items, total = request.app.state.store.list_outbox(recipient_user_id, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total}
