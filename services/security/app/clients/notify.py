"""Call G (01 §4): Security -> Notify `POST /internal/events` (02 §6). BEST-EFFORT (01 §5): fired after the change is
committed; errors are swallowed and logged (exception type only) and never change the response. 2 s timeout, no
retries."""

import logging
from typing import Any

import httpx

log = logging.getLogger("security")


class NotifyClient:
    def __init__(self, base_url: str, internal_key: str, transport: httpx.BaseTransport | None = None):
        self._key = internal_key
        self._client = httpx.Client(base_url=base_url.rstrip("/"), timeout=2.0, transport=transport)

    def emit(self, event: dict[str, Any], request_id: str) -> bool:
        headers = {"X-Internal-Key": self._key, "X-Request-Id": request_id}
        try:
            response = self._client.post("/internal/events", json=event, headers=headers)
        except Exception as exc:
            log.warning(
                "request_id=%s event %s not recorded: %s", request_id, event.get("event_type"), type(exc).__name__
            )
            return False
        if response.status_code != 201:
            log.warning(
                "request_id=%s event %s rejected by notify: status=%s",
                request_id,
                event.get("event_type"),
                response.status_code,
            )
            return False
        return True

    def close(self) -> None:
        self._client.close()
