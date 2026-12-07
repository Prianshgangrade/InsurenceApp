"""Wire schemas for 02 §6. Inputs are strict (no coercion, unknown fields rejected -> 422); outputs are exact."""

import json
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator

from app.deps import UUID_PATTERN

Uuid = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
ActorRole = Literal["CLIENT", "ADMIN", "SYSTEM", "ANONYMOUS"]
EntityType = Literal["USER", "QUOTE", "POLICY", "CLAIM", "INVOICE", "PAYMENT", "PAYOUT", "PLAN"]
DATETIME_PATTERN = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"
MAX_DATA_BYTES = 4096


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class NotificationIn(_Strict):
    title: Annotated[str, StringConstraints(min_length=1, max_length=100)]
    message: Annotated[str, StringConstraints(min_length=1, max_length=500)]


class EventIn(_Strict):
    event_type: Annotated[str, StringConstraints(pattern=r"^[A-Z][A-Z0-9_]{2,63}$")]
    actor_user_id: Uuid | None
    actor_role: ActorRole
    entity_type: EntityType
    entity_id: Uuid | None
    summary: Annotated[str, StringConstraints(min_length=1, max_length=300)]
    data: dict[str, Any]
    recipient_user_id: Uuid | None = None
    notification: NotificationIn | None = None

    @field_validator("data")
    @classmethod
    def _data_size(cls, value: dict[str, Any]) -> dict[str, Any]:
        size = len(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        if size > MAX_DATA_BYTES:
            raise ValueError(f"data must be <= {MAX_DATA_BYTES} bytes serialized (got {size})")
        return value


class EventAck(BaseModel):
    audit_event_id: str
    notification_id: str | None


class AuditEventOut(BaseModel):
    id: str
    event_type: str
    actor_user_id: str | None
    actor_role: ActorRole
    entity_type: EntityType
    entity_id: str | None
    summary: str
    data: dict[str, Any]
    request_id: str | None
    created_at: str


class NotificationOut(BaseModel):
    id: str
    user_id: str
    event_type: str
    title: str
    message: str
    entity_type: EntityType
    entity_id: str | None
    read: bool
    read_at: str | None
    created_at: str


class AuditEventPage(BaseModel):
    items: list[AuditEventOut]
    page: int
    page_size: int
    total: int


class NotificationPage(BaseModel):
    items: list[NotificationOut]
    page: int
    page_size: int
    total: int
    unread_count: int


class ReadAllResult(BaseModel):
    updated: int
