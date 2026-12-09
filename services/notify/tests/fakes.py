"""In-memory test double for the Repository port (same semantics as repo/mongo.py: newest first, `_id`-style tie
break, idempotent read marking, ownership scoping). Peers do not exist for Notify (leaf service), so this is the
only fake the suite needs."""

from datetime import datetime
from typing import Any

from app.repo.base import AuditFilter


def _newest_first(docs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(docs, key=lambda d: (d["created_at"], d["id"]), reverse=True)


class InMemoryRepository:
    def __init__(self) -> None:
        self.audit: list[dict[str, Any]] = []
        self.notifications: list[dict[str, Any]] = []
        self.bootstrap_calls = 0
        self.closed = False

    async def ping(self) -> bool:
        return True

    async def bootstrap(self) -> None:
        self.bootstrap_calls += 1

    async def close(self) -> None:
        self.closed = True

    async def insert_audit_event(self, doc: dict[str, Any]) -> None:
        self.audit.append(dict(doc))

    async def insert_notification(self, doc: dict[str, Any]) -> None:
        self.notifications.append(dict(doc))

    async def list_notifications(
        self, user_id: str, unread: bool | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int, int]:
        mine = [d for d in self.notifications if d["user_id"] == user_id]
        unread_count = sum(1 for d in mine if not d["read"])
        if unread is not None:
            mine = [d for d in mine if d["read"] is (not unread)]
        ordered = _newest_first(mine)
        start = (page - 1) * page_size
        return [dict(d) for d in ordered[start : start + page_size]], len(ordered), unread_count

    async def mark_notification_read(self, user_id: str, notification_id: str, now: datetime) -> dict[str, Any] | None:
        for doc in self.notifications:
            if doc["id"] == notification_id and doc["user_id"] == user_id:
                if not doc["read"]:
                    doc["read"], doc["read_at"] = True, now
                return dict(doc)
        return None

    async def mark_all_read(self, user_id: str, now: datetime) -> int:
        changed = 0
        for doc in self.notifications:
            if doc["user_id"] == user_id and not doc["read"]:
                doc["read"], doc["read_at"] = True, now
                changed += 1
        return changed

    async def notifications_after(self, after: tuple[datetime, str] | None, limit: int) -> list[dict[str, Any]]:
        ordered = sorted(self.notifications, key=lambda d: (d["created_at"], d["id"]))
        if after is not None:
            ordered = [d for d in ordered if (d["created_at"], d["id"]) > after]
        return [dict(d) for d in ordered[:limit]]

    async def list_audit_events(self, flt: AuditFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        def matches(doc: dict[str, Any]) -> bool:
            return (
                (flt.event_type is None or doc["event_type"] == flt.event_type)
                and (flt.entity_type is None or doc["entity_type"] == flt.entity_type)
                and (flt.entity_id is None or doc["entity_id"] == flt.entity_id)
                and (flt.actor_user_id is None or doc["actor_user_id"] == flt.actor_user_id)
                and (flt.created_from is None or doc["created_at"] >= flt.created_from)
                and (flt.created_to is None or doc["created_at"] <= flt.created_to)
            )

        ordered = _newest_first([d for d in self.audit if matches(d)])
        start = (page - 1) * page_size
        return [dict(d) for d in ordered[start : start + page_size]], len(ordered)

    async def get_audit_event(self, event_id: str) -> dict[str, Any] | None:
        return next((dict(d) for d in self.audit if d["id"] == event_id), None)
