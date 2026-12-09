"""Calls to the other services (01 §4).

- O / P, on behalf of a user: the caller's X-User-Id / X-User-Role exactly as the gateway injected them (01 §3), plus
  X-Internal-Key and X-Request-Id. Read routes only (and POST /rag/query). 5 s timeout, no retries.
- N / R / S, internal reads for the update loop (X-Internal-Key + X-Request-Id only).
- Q, Security incidents (best-effort, 2 s).
- T / U / V / W / X, the admin pass (fraud watch, copilot; 04 §10.10-10.11): internal claims list, the copilot's
  auto-approve, the claim assessment, the policy's coverage, the owner's standing.
Failures surface as PeerError; the caller decides (a failed tool is reported to the model, a failed loop step waits for
the next tick). Response bodies and request bodies are never logged.
"""

import logging
from dataclasses import dataclass
from typing import Any

import httpx

log = logging.getLogger("agents")


class PeerError(Exception):
    def __init__(self, status: int | None, reason: str):
        super().__init__(reason)
        self.status = status  # the peer's HTTP status, None when unreachable / timed out
        self.reason = reason  # "timeout" | "unreachable" | "status"


@dataclass(frozen=True)
class OnBehalfOf:
    user_id: str
    role: str
    request_id: str


class Peers:
    def __init__(self, settings: Any, transport: httpx.BaseTransport | None = None):
        self._key = settings.internal_api_key
        self._urls = {
            "policy": settings.policy_service_url.rstrip("/"),
            "claims": settings.claims_service_url.rstrip("/"),
            "billing": settings.billing_service_url.rstrip("/"),
            "notify": settings.notify_service_url.rstrip("/"),
            "rag": settings.rag_service_url.rstrip("/"),
            "security": settings.security_service_url.rstrip("/"),
        }
        self._client = httpx.Client(transport=transport)

    def close(self) -> None:
        self._client.close()

    def _send(
        self,
        peer: str,
        method: str,
        path: str,
        headers: dict[str, str],
        timeout: float,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
    ) -> Any:
        url = self._urls[peer] + path
        try:
            response = self._client.request(method, url, params=params, json=body, headers=headers, timeout=timeout)
        except httpx.TimeoutException:
            log.warning("request_id=%s %s %s timed out", headers.get("X-Request-Id"), peer, path)
            raise PeerError(None, "timeout") from None
        except httpx.HTTPError as exc:
            log.warning("request_id=%s %s %s failed: %s", headers.get("X-Request-Id"), peer, path, type(exc).__name__)
            raise PeerError(None, "unreachable") from None
        if not 200 <= response.status_code < 300:
            log.info("request_id=%s %s %s status=%s", headers.get("X-Request-Id"), peer, path, response.status_code)
            raise PeerError(response.status_code, "status")
        try:
            return response.json()
        except ValueError:
            raise PeerError(response.status_code, "status") from None

    # ---- O / P: on behalf of the caller --------------------------------------------------------------------------
    def obo_get(self, who: OnBehalfOf, peer: str, path: str, params: dict[str, Any] | None = None) -> Any:
        headers = {
            "X-Internal-Key": self._key,
            "X-User-Id": who.user_id,
            "X-User-Role": who.role,
            "X-Request-Id": who.request_id,
        }
        return self._send(peer, "GET", path, headers, 5.0, params=params)

    def obo_post(self, who: OnBehalfOf, peer: str, path: str, body: dict[str, Any]) -> Any:
        """A read that is a POST (Policy's POST /plans/recommend): computes, never writes."""
        headers = {
            "X-Internal-Key": self._key,
            "X-User-Id": who.user_id,
            "X-User-Role": who.role,
            "X-Request-Id": who.request_id,
        }
        return self._send(peer, "POST", path, headers, 5.0, body=body)

    def obo_rag_query(self, who: OnBehalfOf, question: str) -> Any:
        headers = {
            "X-Internal-Key": self._key,
            "X-User-Id": who.user_id,
            "X-User-Role": who.role,
            "X-Request-Id": who.request_id,
        }
        return self._send("rag", "POST", "/rag/query", headers, 9.0, body={"question": question})

    # ---- N / R / S: internal reads for the update loop -----------------------------------------------------------
    def _internal(self, request_id: str) -> dict[str, str]:
        return {"X-Internal-Key": self._key, "X-Request-Id": request_id}

    def notification_feed(self, after: str | None, limit: int, request_id: str) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": limit}
        if after:
            params["after"] = after
        return self._send("notify", "GET", "/internal/notifications/feed", self._internal(request_id), 2.0, params)

    def invoices_due_soon(self, due_on_or_before: str, request_id: str) -> dict[str, Any]:
        params = {"due_on_or_before": due_on_or_before}
        return self._send("billing", "GET", "/internal/invoices/due-soon", self._internal(request_id), 5.0, params)

    def policies_expiring(self, end_on_or_before: str, request_id: str) -> dict[str, Any]:
        params = {"end_on_or_before": end_on_or_before}
        return self._send("policy", "GET", "/internal/policies/expiring", self._internal(request_id), 5.0, params)

    # ---- T / U / V / W / X: the admin pass ----------------------------------------------------------------------
    def internal_claims(self, request_id: str, status: str | None = None, owner: str | None = None) -> list[dict]:
        params: dict[str, Any] = {"limit": 200}
        if status:
            params["status"] = status
        if owner:
            params["owner_user_id"] = owner
        return list(self._send("claims", "GET", "/internal/claims", self._internal(request_id), 5.0, params)["items"])

    def auto_approve(self, claim_id: str, amount: int, note: str, request_id: str) -> dict[str, Any]:
        body = {"approved_amount_inr": amount, "note": note}
        path = f"/internal/claims/{claim_id}/auto-approve"
        return self._send("claims", "POST", path, self._internal(request_id), 5.0, body=body)

    def assessment(self, claim_id: str, request_id: str) -> dict[str, Any] | None:
        """None when Rag has no assessment for the claim (404)."""
        try:
            return self._send("rag", "GET", f"/internal/claim-assessments/{claim_id}", self._internal(request_id), 5.0)
        except PeerError as exc:
            if exc.status == 404:
                return None
            raise

    def coverage(self, policy_id: str, incident_date: str, request_id: str) -> dict[str, Any]:
        path = f"/internal/policies/{policy_id}/coverage"
        params = {"incident_date": incident_date}
        return self._send("policy", "GET", path, self._internal(request_id), 5.0, params)

    def standing(self, user_id: str, request_id: str) -> str:
        path = f"/internal/users/{user_id}/standing"
        return str(self._send("security", "GET", path, self._internal(request_id), 2.0)["status"])

    # ---- Q: Security incidents (best-effort) ---------------------------------------------------------------------
    def report_incident(self, incident: dict[str, Any], request_id: str) -> bool:
        try:
            self._send("security", "POST", "/internal/incidents", self._internal(request_id), 2.0, body=incident)
            return True
        except PeerError:
            return False
        except Exception as exc:  # never changes the outcome (04 §6.10)
            log.warning("request_id=%s incident not reported: %s", request_id, type(exc).__name__)
            return False
