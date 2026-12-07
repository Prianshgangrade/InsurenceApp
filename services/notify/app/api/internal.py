"""POST /internal/events - service-to-service only (never proxied; X-Internal-Key enforced by the middleware)."""

import uuid

from fastapi import APIRouter, Request

from app.deps import Clock, Repo
from app.domain.events import plan_event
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
