"""Shared HTTP plumbing for peer calls (01 §3).

- Internal calls carry ONLY X-Internal-Key and X-Request-Id (the inbound request id is forwarded).
- Timeouts: 5 s to Underwriting/Billing, 2 s to Notify. No automatic retries.
- Failure mapping: timeout -> 504 UPSTREAM_TIMEOUT; unreachable / connection error / 5xx / unexpected response ->
  502 UPSTREAM_UNAVAILABLE. A peer 4xx is passed through only where 02 says so (handled by each client).
"""

import logging
from typing import Any

import httpx

from app.errors import ApiError

log = logging.getLogger("policy")


def upstream_unavailable(peer: str) -> ApiError:
    return ApiError(502, "UPSTREAM_UNAVAILABLE", f"{peer} service is unavailable")


def upstream_timeout(peer: str) -> ApiError:
    return ApiError(504, "UPSTREAM_TIMEOUT", f"{peer} service timed out")


def is_error_envelope(body: Any) -> bool:
    if not isinstance(body, dict) or set(body) != {"error"} or not isinstance(body["error"], dict):
        return False
    err = body["error"]
    return isinstance(err.get("code"), str) and isinstance(err.get("message"), str)


class PeerClient:
    peer = "peer"

    def __init__(
        self,
        base_url: str,
        internal_key: str,
        timeout_s: float,
        transport: httpx.BaseTransport | None = None,
    ):
        self._internal_key = internal_key
        self._client = httpx.Client(base_url=base_url.rstrip("/"), timeout=timeout_s, transport=transport)

    def _request(
        self, method: str, path: str, *, request_id: str, json: Any = None, params: dict[str, Any] | None = None
    ) -> httpx.Response:
        headers = {"X-Internal-Key": self._internal_key, "X-Request-Id": request_id}
        try:
            response = self._client.request(method, path, json=json, params=params, headers=headers)
        except httpx.TimeoutException:
            log.warning("request_id=%s %s %s %s timed out", request_id, self.peer, method, path)
            raise upstream_timeout(self.peer) from None
        except httpx.HTTPError as exc:
            log.warning("request_id=%s %s %s %s failed: %s", request_id, self.peer, method, path, type(exc).__name__)
            raise upstream_unavailable(self.peer) from None
        log.info("request_id=%s %s %s %s -> %s", request_id, self.peer, method, path, response.status_code)
        return response

    def _json(self, response: httpx.Response, request_id: str) -> Any:
        try:
            return response.json()
        except ValueError:
            log.warning("request_id=%s %s returned a non-JSON body", request_id, self.peer)
            raise upstream_unavailable(self.peer) from None

    def _unexpected(self, response: httpx.Response, request_id: str) -> ApiError:
        log.warning("request_id=%s %s unexpected response status=%s", request_id, self.peer, response.status_code)
        return upstream_unavailable(self.peer)

    def close(self) -> None:
        self._client.close()
