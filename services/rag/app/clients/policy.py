"""Call J (01 §4): Rag -> Policy `GET /internal/policies/{id}/coverage` (02 §2). Gives the claim-documents flow the
policy's product, owner, term and amounts. 5 s timeout, no retries. A peer 404 is a 404 for the caller; anything else
that is not a clean 200 is a 502, a timeout a 504 (01 §3)."""

import logging
from typing import Any

import httpx

from app.errors import ApiError

log = logging.getLogger("rag")

_REQUIRED = ("owner_user_id", "product_type", "covered")


def _unavailable() -> ApiError:
    return ApiError(502, "UPSTREAM_UNAVAILABLE", "policy service is unavailable")


class PolicyClient:
    def __init__(self, base_url: str, internal_key: str, transport: httpx.BaseTransport | None = None):
        self._key = internal_key
        self._client = httpx.Client(base_url=base_url.rstrip("/"), timeout=5.0, transport=transport)

    def coverage(self, policy_id: str, incident_date: str, request_id: str) -> dict[str, Any]:
        headers = {"X-Internal-Key": self._key, "X-Request-Id": request_id}
        try:
            response = self._client.get(
                f"/internal/policies/{policy_id}/coverage", params={"incident_date": incident_date}, headers=headers
            )
        except httpx.TimeoutException:
            log.warning("request_id=%s policy coverage timed out", request_id)
            raise ApiError(504, "UPSTREAM_TIMEOUT", "policy service timed out") from None
        except httpx.HTTPError as exc:
            log.warning("request_id=%s policy coverage failed: %s", request_id, type(exc).__name__)
            raise _unavailable() from None
        if response.status_code == 404:
            raise ApiError(404, "NOT_FOUND", "Policy not found")
        if response.status_code != 200:
            log.warning("request_id=%s policy coverage returned status=%s", request_id, response.status_code)
            raise _unavailable()
        try:
            data = response.json()
        except ValueError:
            raise _unavailable() from None
        if not isinstance(data, dict) or any(key not in data for key in _REQUIRED):
            raise _unavailable()
        return data

    def close(self) -> None:
        self._client.close()
