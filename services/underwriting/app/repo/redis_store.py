"""Redis implementation (redis-py asyncio). Owns ONLY keys with prefix `uw:` (03 §3):

- `uw:assessment:{id}`    STRING  JSON of Assessment (02 §3)                TTL 7 days
- `uw:assessments:recent` ZSET    member = id, score = created_at epoch ms  no TTL; trimmed to newest 1000 per insert

Only Redis 5-compatible commands are used (SET EX, ZADD, ZREMRANGEBYRANK, ZREVRANGE, MGET, ZREM, PING).
"""

import inspect
import json
from typing import Any

from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff

KEY_PREFIX = "uw:"
RECENT_KEY = "uw:assessments:recent"
ASSESSMENT_TTL_SECONDS = 7 * 24 * 60 * 60
RECENT_LIMIT = 1000


def assessment_key(assessment_id: str) -> str:
    return f"uw:assessment:{assessment_id}"


class RedisRepository:
    def __init__(self, client: Any):
        self._r = client

    @classmethod
    def from_url(cls, url: str) -> "RedisRepository":
        # protocol=2: the local Redis 5 has no HELLO/RESP3. Short socket timeouts + a single retry keep /health
        # answering DOWN inside the gateway's 2 s budget and keep a Redis outage well under Policy's 5 s timeout.
        # `localhost` resolves to ::1 first on Windows while the native Redis 5 build listens on IPv4 only; the async
        # connect would burn the whole 1 s timeout on ::1. Pin it to 127.0.0.1 (same host, no fallback needed).
        url = url.replace("://localhost:", "://127.0.0.1:", 1).replace("@localhost:", "@127.0.0.1:", 1)
        client = Redis.from_url(
            url,
            decode_responses=True,
            protocol=2,
            socket_connect_timeout=1,
            socket_timeout=2,
            retry=Retry(NoBackoff(), 1),
            client_name="underwriting-service",
        )
        return cls(client)

    async def ping(self) -> bool:
        try:
            return bool(await self._r.ping())
        except Exception:
            return False

    async def close(self) -> None:
        closer = getattr(self._r, "aclose", None) or self._r.close
        result = closer()
        if inspect.isawaitable(result):
            await result

    async def save(self, doc: dict[str, Any], created_ms: int) -> None:
        payload = json.dumps(doc, separators=(",", ":"), ensure_ascii=False)
        async with self._r.pipeline(transaction=True) as pipe:  # MULTI/EXEC: the key and its index appear together
            pipe.set(assessment_key(doc["id"]), payload, ex=ASSESSMENT_TTL_SECONDS)
            pipe.zadd(RECENT_KEY, {doc["id"]: created_ms})
            pipe.zremrangebyrank(RECENT_KEY, 0, -(RECENT_LIMIT + 1))  # keep only the newest 1000 members
            await pipe.execute()

    async def get(self, assessment_id: str) -> dict[str, Any] | None:
        raw = await self._r.get(assessment_key(assessment_id))
        return json.loads(raw) if raw is not None else None

    async def recent(self) -> list[dict[str, Any]]:
        ids: list[str] = await self._r.zrevrange(RECENT_KEY, 0, RECENT_LIMIT - 1)
        if not ids:
            return []
        raws = await self._r.mget([assessment_key(i) for i in ids])
        expired = [i for i, raw in zip(ids, raws, strict=True) if raw is None]
        if expired:
            await self._r.zrem(RECENT_KEY, *expired)
        return [json.loads(raw) for raw in raws if raw is not None]
