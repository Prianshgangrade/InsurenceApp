"""Pure event logic (02 §6): every event becomes exactly one audit record; a notification is created iff BOTH
`recipient_user_id` and `notification` are non-null. No I/O here, so it is trivially unit-testable."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any


@dataclass(frozen=True)
class EventPlan:
    audit: dict[str, Any]
    notification: dict[str, Any] | None


def plan_event(
    payload: Mapping[str, Any],
    *,
    request_id: str | None,
    now: datetime,
    new_id: Callable[[], str],
) -> EventPlan:
    audit = {
        "id": new_id(),
        "event_type": payload["event_type"],
        "actor_user_id": payload["actor_user_id"],
        "actor_role": payload["actor_role"],
        "entity_type": payload["entity_type"],
        "entity_id": payload["entity_id"],
        "summary": payload["summary"],
        "data": dict(payload["data"]),
        "request_id": request_id,
        "created_at": now,
    }
    recipient = payload.get("recipient_user_id")
    note = payload.get("notification")
    notification = None
    if recipient is not None and note is not None:
        notification = {
            "id": new_id(),
            "user_id": recipient,
            "event_type": payload["event_type"],
            "title": note["title"],
            "message": note["message"],
            "entity_type": payload["entity_type"],
            "entity_id": payload["entity_id"],
            "read": False,
            "read_at": None,
            "created_at": now,
        }
    return EventPlan(audit=audit, notification=notification)
