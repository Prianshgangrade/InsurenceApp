"""Microsoft Foundry over its OpenAI-compatible API (04 §10.2, §10.5): Chat Completions with tool calling for the
planner and the email summary. Failure mapping as everywhere else (01 §3): timeout -> 504, unreachable / non-200
-> 502. The API key is sent in the `api-key` header and never logged."""

import logging
from typing import Any

import httpx

from app.errors import ApiError

log = logging.getLogger("agents")


class FoundryHttp:
    def __init__(self, endpoint: str, api_key: str, transport: httpx.BaseTransport | None = None):
        self._client = httpx.Client(base_url=endpoint.rstrip("/"), headers={"api-key": api_key}, transport=transport)

    def post(self, path: str, body: dict[str, Any], timeout: float, request_id: str = "-") -> dict[str, Any]:
        try:
            response = self._client.post(path, json=body, timeout=timeout)
        except httpx.TimeoutException:
            log.warning("request_id=%s foundry %s timed out", request_id, path)
            raise ApiError(504, "UPSTREAM_TIMEOUT", "foundry service timed out") from None
        except httpx.HTTPError as exc:
            log.warning("request_id=%s foundry %s failed: %s", request_id, path, type(exc).__name__)
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable") from None
        if response.status_code != 200:
            log.warning("request_id=%s foundry %s returned status=%s", request_id, path, response.status_code)
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable")
        try:
            data = response.json()
        except ValueError:
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable") from None
        if not isinstance(data, dict):
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", "foundry service is unavailable")
        return data
