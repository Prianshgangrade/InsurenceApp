"""POST /internal/events - service-to-service only (never proxied; X-Internal-Key enforced by the middleware)."""

import base64
import binascii
import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request

from app.deps import Clock, Repo
from app.domain.events import plan_event
from app.domain.serialize import notification_out
from app.domain.timeutil import to_iso
from app.errors import ApiError
from app.schemas import EventAck, EventIn

router = APIRouter()


@router.post("/internal/events", status_code=201, response_model=EventAck)
async def record_event(event: EventIn, request: Request, repo: Repo, clock: Clock) -> EventAck:
    plan = plan_event(
        event.model_dump(),
        request_id=request.state.request_id,
        now=clock(),
        new_id=lambda: str(uuid.uuid4()),
    )
    await repo.insert_audit_event(plan.audit)  # the audit trail is written first and always
    if plan.notification is not None:
        await repo.insert_notification(plan.notification)
    return EventAck(
        audit_event_id=plan.audit["id"],
        notification_id=plan.notification["id"] if plan.notification else None,
    )


# ---- GET /internal/notifications/feed (02 §6, call N: Agents -> Notify) ------------------------------------------
def encode_cursor(created_at: datetime, notification_id: str) -> str:
    raw = f"{to_iso(created_at)}|{notification_id}".encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    """Opaque to callers; anything that is not a cursor we issued -> 422 on `after`."""
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        at, notification_id = raw.split("|", 1)
        parsed = datetime.fromisoformat(at.replace("Z", "+00:00"))
        uuid.UUID(notification_id)
    except (ValueError, binascii.Error, UnicodeDecodeError):
        raise ApiError(
            422, "VALIDATION_ERROR", "Request validation failed", [{"field": "after", "issue": "not a valid cursor"}]
        ) from None
    return parsed, notification_id


@router.get("/internal/notifications/feed")
async def notification_feed(
    repo: Repo,
    after: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 100,
) -> dict[str, Any]:
    position = decode_cursor(after) if after else None
    docs = await repo.notifications_after(position, limit)
    items = []
    for doc in docs:
        out = notification_out(doc)
        out.pop("read"), out.pop("read_at")
        items.append(out)
    next_cursor = encode_cursor(docs[-1]["created_at"], docs[-1]["id"]) if docs else None
    return {"items": items, "next_cursor": next_cursor}
