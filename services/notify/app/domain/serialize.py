"""Repository documents -> wire dicts (datetimes become ISO strings; no storage fields leak)."""

from typing import Any

from app.domain.timeutil import to_iso


def audit_out(doc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": doc["id"],
        "event_type": doc["event_type"],
        "actor_user_id": doc["actor_user_id"],
        "actor_role": doc["actor_role"],
        "entity_type": doc["entity_type"],
        "entity_id": doc["entity_id"],
        "summary": doc["summary"],
        "data": doc["data"],
        "request_id": doc["request_id"],
        "created_at": to_iso(doc["created_at"]),
    }


def notification_out(doc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": doc["id"],
        "user_id": doc["user_id"],
        "event_type": doc["event_type"],
        "title": doc["title"],
        "message": doc["message"],
        "entity_type": doc["entity_type"],
        "entity_id": doc["entity_id"],
        "read": doc["read"],
        "read_at": to_iso(doc["read_at"]) if doc["read_at"] is not None else None,
        "created_at": to_iso(doc["created_at"]),
    }
