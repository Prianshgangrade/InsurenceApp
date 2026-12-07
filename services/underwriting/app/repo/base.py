"""Storage port. The API layer only knows this protocol; Redis is the implementation (repo/redis_store.py).

Assessments cross this boundary as plain JSON-ready dicts in the exact `Assessment` wire shape (02 §3).
"""

from typing import Any, Protocol


class Repository(Protocol):
    async def ping(self) -> bool:
        """True iff the store answers. Must never raise."""

    async def close(self) -> None: ...

    async def save(self, doc: dict[str, Any], created_ms: int) -> None:
        """Store the assessment (TTL 7 d) and index it in the recent set (trimmed to the newest 1000)."""

    async def get(self, assessment_id: str) -> dict[str, Any] | None:
        """None when unknown or TTL-expired."""

    async def recent(self) -> list[dict[str, Any]]:
        """Up to the 1000 most recent assessments, newest first. Members whose key expired are skipped and removed."""
