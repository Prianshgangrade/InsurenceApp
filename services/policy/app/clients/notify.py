"""Call G (01 §4): Policy -> Notify `POST /internal/events` (02 §6). BEST-EFFORT (01 §5): fired after the primary
change is committed; errors are swallowed and logged and never change the primary response. 2 s timeout."""

import logging
from typing import Any

from app.clients.base import PeerClient

log = logging.getLogger("policy")


class NotifyClient(PeerClient):
    peer = "notify"

    def emit(self, event: dict[str, Any], request_id: str) -> bool:
        try:
            response = self._request("POST", "/internal/events", request_id=request_id, json=event)
        except Exception as exc:  # ApiError from the mapping, or anything unexpected: never propagate
            log.warning("request_id=%s event %s not recorded: %s", request_id, event.get("event_type"), exc)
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
