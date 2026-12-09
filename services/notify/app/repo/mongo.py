"""MongoDB implementation (PyMongo async API). Owns database `notify_db`: collections `audit_events` and
`notifications` (03 §6). `_id` holds the UUID string and is exposed as `id`."""

import inspect
from typing import Any

from pymongo import ASCENDING, DESCENDING, AsyncMongoClient

from app.repo.base import AuditFilter

AUDIT = "audit_events"
NOTIFICATIONS = "notifications"
# (collection, keys, explicit name). Explicit names make create_index idempotent. Mirrors 03 §6 exactly.
INDEXES: list[tuple[str, list[tuple[str, int]], str]] = [
    (AUDIT, [("created_at", DESCENDING)], "created_at_desc"),
    (AUDIT, [("entity_type", ASCENDING), ("entity_id", ASCENDING), ("created_at", DESCENDING)], "entity_created"),
    (AUDIT, [("actor_user_id", ASCENDING), ("created_at", DESCENDING)], "actor_created"),
    (AUDIT, [("event_type", ASCENDING), ("created_at", DESCENDING)], "event_type_created"),
    (NOTIFICATIONS, [("user_id", ASCENDING), ("read", ASCENDING), ("created_at", DESCENDING)], "user_read_created"),
    (NOTIFICATIONS, [("created_at", ASCENDING), ("_id", ASCENDING)], "created_id_asc"),  # the feed (02 §6)
]
_NEWEST_FIRST = [("created_at", DESCENDING), ("_id", DESCENDING)]  # _id breaks same-millisecond ties deterministically


def _to_doc(doc: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in doc.items() if k != "id"}
    out["_id"] = doc["id"]
    return out


def _from_doc(doc: dict[str, Any] | None) -> dict[str, Any] | None:
    if doc is None:
        return None
    out = {k: v for k, v in doc.items() if k != "_id"}
    out["id"] = doc["_id"]
    return out


class MongoRepository:
    def __init__(self, client: Any, db: Any):
        self._client = client
        self._db = db
        self._audit = db[AUDIT]
        self._notifications = db[NOTIFICATIONS]

    @classmethod
    def from_url(cls, url: str) -> "MongoRepository":
        # tz_aware: datetimes come back as aware UTC. 1 s timeouts keep /health answering DOWN well inside the
        # gateway's 2 s per-service budget (01 §4) when Mongo is unreachable; a healthy local Mongo answers in ms.
        client = AsyncMongoClient(
            url, tz_aware=True, serverSelectionTimeoutMS=1000, connectTimeoutMS=1000, appname="notify-service"
        )
        return cls(client, client.get_default_database(default="notify_db"))

    async def ping(self) -> bool:
        try:
            await self._db.command("ping")
            return True
        except Exception:
            return False

    async def bootstrap(self) -> None:
        for collection, keys, name in INDEXES:
            await self._db[collection].create_index(keys, name=name)

    async def close(self) -> None:
        result = self._client.close()
        if inspect.isawaitable(result):
            await result

    # ---- writes -----------------------------------------------------------------------------------------
    async def insert_audit_event(self, doc: dict[str, Any]) -> None:
        await self._audit.insert_one(_to_doc(doc))

    async def insert_notification(self, doc: dict[str, Any]) -> None:
        await self._notifications.insert_one(_to_doc(doc))

    # ---- notifications ----------------------------------------------------------------------------------
    async def list_notifications(
        self, user_id: str, unread: bool | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int, int]:
        flt: dict[str, Any] = {"user_id": user_id}
        if unread is True:
            flt["read"] = False
        elif unread is False:
            flt["read"] = True
        total = await self._notifications.count_documents(flt)
        unread_count = await self._notifications.count_documents({"user_id": user_id, "read": False})
        cursor = self._notifications.find(flt).sort(_NEWEST_FIRST).skip((page - 1) * page_size).limit(page_size)
        docs = await cursor.to_list(length=None)
        return [_from_doc(d) for d in docs], total, unread_count  # type: ignore[misc]

    async def mark_notification_read(self, user_id: str, notification_id: str, now: Any) -> dict[str, Any] | None:
        await self._notifications.update_one(
            {"_id": notification_id, "user_id": user_id, "read": False}, {"$set": {"read": True, "read_at": now}}
        )
        return _from_doc(await self._notifications.find_one({"_id": notification_id, "user_id": user_id}))

    async def mark_all_read(self, user_id: str, now: Any) -> int:
        result = await self._notifications.update_many(
            {"user_id": user_id, "read": False}, {"$set": {"read": True, "read_at": now}}
        )
        return int(result.modified_count)

    async def notifications_after(self, after: tuple[Any, str] | None, limit: int) -> list[dict[str, Any]]:
        flt: dict[str, Any] = {}
        if after is not None:
            at, last_id = after
            flt = {"$or": [{"created_at": {"$gt": at}}, {"created_at": at, "_id": {"$gt": last_id}}]}
        cursor = self._notifications.find(flt).sort([("created_at", ASCENDING), ("_id", ASCENDING)]).limit(limit)
        return [_from_doc(d) for d in await cursor.to_list(length=None)]  # type: ignore[misc]

    # ---- audit (read-only) ------------------------------------------------------------------------------
    async def list_audit_events(self, flt: AuditFilter, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        query: dict[str, Any] = {
            k: v
            for k, v in {
                "event_type": flt.event_type,
                "entity_type": flt.entity_type,
                "entity_id": flt.entity_id,
                "actor_user_id": flt.actor_user_id,
            }.items()
            if v is not None
        }
        bounds: dict[str, Any] = {}
        if flt.created_from is not None:
            bounds["$gte"] = flt.created_from
        if flt.created_to is not None:
            bounds["$lte"] = flt.created_to
        if bounds:
            query["created_at"] = bounds
        total = await self._audit.count_documents(query)
        cursor = self._audit.find(query).sort(_NEWEST_FIRST).skip((page - 1) * page_size).limit(page_size)
        docs = await cursor.to_list(length=None)
        return [_from_doc(d) for d in docs], total  # type: ignore[misc]

    async def get_audit_event(self, event_id: str) -> dict[str, Any] | None:
        return _from_doc(await self._audit.find_one({"_id": event_id}))
