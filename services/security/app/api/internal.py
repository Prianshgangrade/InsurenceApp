"""Service-to-service routes (02 §10): Rag reports an incident (call L), the gateway asks for a standing (call M).
They need X-Internal-Key (middleware) and ignore user headers."""

from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.deps import UUID_RE, Clock, StoreDep
from app.domain.timeutil import to_iso
from app.errors import validation_error
from app.schemas import IncidentIn

router = APIRouter()


def _recorded_event(incident: dict[str, Any]) -> dict[str, Any]:
    """Audit event (02 §7): which rules fired and where, never the text."""
    return {
        "event_type": "SECURITY_INCIDENT_RECORDED",
        "actor_user_id": None,
        "actor_role": "SYSTEM",
        "entity_type": "USER",
        "entity_id": incident["user_id"],
        "summary": "A prompt-injection attempt was recorded",
        "data": {"incident_id": incident["id"], "source": incident["source"], "patterns": incident["patterns"]},
        "recipient_user_id": None,
        "notification": None,
    }


@router.post("/internal/incidents")
def record_incident(body: IncidentIn, request: Request, store: StoreDep, clock: Clock) -> JSONResponse:
    incident, created = store.record_incident(body.model_dump(), request.state.request_id, to_iso(clock()))
    if created:  # a repeat changes and emits nothing
        request.app.state.notify.emit(_recorded_event(incident), request.state.request_id)  # best-effort (01 §5)
    return JSONResponse(incident, status_code=201 if created else 200)


@router.get("/internal/users/{user_id}/standing")
def standing(user_id: str, store: StoreDep) -> dict[str, str]:
    if not UUID_RE.match(user_id):
        raise validation_error("user_id", "must be a UUID")
    return {"user_id": user_id, "status": store.standing_status(user_id)}
