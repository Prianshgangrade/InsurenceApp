"""Outbound HTTP clients for the three calls Billing may make (01 §4): (C) Policy activate, (F) Claims mark-paid,
(G) Notify events. Internal calls carry ONLY X-Internal-Key and X-Request-Id (01 §3).

Failure mapping (01 §3): unreachable / connection error / 5xx / unexpected response -> 502 UPSTREAM_UNAVAILABLE;
timeout -> 504 UPSTREAM_TIMEOUT. A peer 4xx on an /internal call is a contract bug -> 502 (no pass-through is
defined for Billing). No automatic retries. Notify is best-effort: errors are swallowed and logged.
"""

import logging
from dataclasses import dataclass
from typing import Any

import httpx

from app.errors import ApiError

log = logging.getLogger("billing")

PEER_TIMEOUT_S = 5.0
NOTIFY_TIMEOUT_S = 2.0


class _PeerClient:
    name = "peer"

    def __init__(
        self, base_url: str, internal_key: str, timeout: float, transport: httpx.BaseTransport | None = None
    ) -> None:
        self._key = internal_key
        self._http = httpx.Client(base_url=base_url.rstrip("/"), timeout=timeout, transport=transport)

    def close(self) -> None:
        self._http.close()

    def _headers(self, request_id: str) -> dict[str, str]:
        return {"X-Internal-Key": self._key, "X-Request-Id": request_id, "Content-Type": "application/json"}

    def _post(self, path: str, payload: dict[str, Any], request_id: str, expected_status: int) -> dict[str, Any]:
        try:
            response = self._http.post(path, json=payload, headers=self._headers(request_id))
        except httpx.TimeoutException:
            log.warning("request_id=%s %s POST %s timed out", request_id, self.name, path)
            raise ApiError(504, "UPSTREAM_TIMEOUT", f"The {self.name} service timed out") from None
        except httpx.HTTPError as exc:
            log.warning("request_id=%s %s POST %s failed: %s", request_id, self.name, path, type(exc).__name__)
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", f"The {self.name} service is unavailable") from None
        if response.status_code != expected_status:
            log.warning(
                "request_id=%s %s POST %s answered %s: %s",
                request_id,
                self.name,
                path,
                response.status_code,
                response.text[:300],
            )
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", f"The {self.name} service returned an unexpected response")
        try:
            body = response.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            log.warning("request_id=%s %s POST %s returned a non-object body", request_id, self.name, path)
            raise ApiError(502, "UPSTREAM_UNAVAILABLE", f"The {self.name} service returned an unexpected response")
        return body

    def _unexpected(self, request_id: str, what: str) -> ApiError:
        log.warning("request_id=%s %s contract mismatch: %s", request_id, self.name, what)
        return ApiError(502, "UPSTREAM_UNAVAILABLE", f"The {self.name} service returned an unexpected response")


class PolicyClient(_PeerClient):
    name = "policy"

    def activate(self, policy_id: str, invoice_id: str, paid_at: str, request_id: str) -> dict[str, Any]:
        """(C) POST /internal/policies/{id}/activate -> 200 Policy (idempotent on the Policy side)."""
        body = self._post(
            f"/internal/policies/{policy_id}/activate",
            {"invoice_id": invoice_id, "paid_at": paid_at},
            request_id,
            expected_status=200,
        )
        if body.get("id") != policy_id or body.get("invoice_id") != invoice_id:
            raise self._unexpected(request_id, "activate returned a different policy/invoice")
        if body.get("status") not in ("ACTIVE", "EXPIRED"):  # EXPIRED is derived from a stored ACTIVE
            raise self._unexpected(request_id, f"activate returned status {body.get('status')!r}")
        return body


class ClaimsClient(_PeerClient):
    name = "claims"

    def mark_paid(self, claim_id: str, payout_id: str, paid_at: str, request_id: str) -> dict[str, Any]:
        """(F) POST /internal/claims/{id}/mark-paid -> 200 Claim PAID (idempotent on the Claims side)."""
        body = self._post(
            f"/internal/claims/{claim_id}/mark-paid",
            {"payout_id": payout_id, "paid_at": paid_at},
            request_id,
            expected_status=200,
        )
        if body.get("id") != claim_id or body.get("payout_id") != payout_id or body.get("status") != "PAID":
            raise self._unexpected(request_id, "mark-paid returned a different claim or a non-PAID status")
        return body


class NotifyClient(_PeerClient):
    name = "notify"

    def emit(self, event: dict[str, Any], request_id: str) -> bool:
        """(G) POST /internal/events - BEST-EFFORT: never raises, never changes the primary response."""
        try:
            self._post("/internal/events", event, request_id, expected_status=201)
            return True
        except Exception as exc:  # swallow and log (01 §5)
            log.warning("request_id=%s event %s not delivered: %s", request_id, event.get("event_type"), exc)
            return False


@dataclass
class Peers:
    policy: PolicyClient
    claims: ClaimsClient
    notify: NotifyClient

    @classmethod
    def build(
        cls,
        *,
        policy_url: str,
        claims_url: str,
        notify_url: str,
        internal_key: str,
        transport: httpx.BaseTransport | None = None,
    ) -> "Peers":
        return cls(
            policy=PolicyClient(policy_url, internal_key, PEER_TIMEOUT_S, transport),
            claims=ClaimsClient(claims_url, internal_key, PEER_TIMEOUT_S, transport),
            notify=NotifyClient(notify_url, internal_key, NOTIFY_TIMEOUT_S, transport),
        )

    def close(self) -> None:
        for client in (self.policy, self.claims, self.notify):
            client.close()
