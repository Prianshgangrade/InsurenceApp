"""Storage port. The service layer only knows this protocol; MongoDB is one implementation (repo/mongo.py).

Documents cross this boundary as plain dicts with an `id` key (storage `_id` never leaks) and tz-aware
`datetime` values. There is deliberately NO update/delete for audit events (append-only, 03 §6).
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol


@dataclass(frozen=True)
class AuditFilter:
    event_type: str | None = None
    entity_type: str | None = None
    entity_id: str | None = None
    actor_user_id: str | None = None
    created_from: datetime | None = None  # inclusive
    created_to: datetime | None = None  # inclusive


class Repository(Protocol):
    async def ping(self) -> bool:
        """True iff the database answers. Must never raise."""

    async def bootstrap(self) -> None:
        """Create indexes (idempotent)."""

    async def close(self) -> None: ...

    async def insert_audit_event(self, doc: dict[str, Any]) -> None: ...

    async def insert_notification(self, doc: dict[str, Any]) -> None: ...

    async def list_notifications(
        self, user_id: str, unread: bool | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int, int]:
        """-> (items newest first, total matching, unread_count for the user regardless of the filter)."""

    async def mark_notification_read(self, user_id: str, notification_id: str, now: datetime) -> dict[str, Any] | None:
        """Idempotent. None when it does not exist or belongs to another user."""

    async def mark_all_read(self, user_id: str, now: datetime) -> int: ...

    async def notifications_after(self, after: tuple[datetime, str] | None, limit: int) -> list[dict[str, Any]]:
        """Feed (02 §6): notifications strictly after (created_at, id), oldest first, at most `limit`."""

    async def list_audit_events(self, flt: AuditFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        """-> (items newest first, total matching)."""

    async def get_audit_event(self, event_id: str) -> dict[str, Any] | None: ...
