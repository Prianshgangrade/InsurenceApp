"""Call L (01 §4): Rag -> Security `POST /internal/incidents` (02 §10). BEST-EFFORT (01 §5): fired when the injection
screen (04 §6.10) trips on a CLIENT's input; errors are swallowed and logged (the exception TYPE only) and never change
the response. 2 s timeout, no retries. The screened text itself never reaches a log line: only its redacted snippet
(<= 200 characters) goes to Security."""

import logging
from typing import Any

import httpx

from app.domain.redact import redact
from app.domain.screening import SNIPPET_MAX, Screening

log = logging.getLogger("rag")


class SecurityClient:
    def __init__(self, base_url: str, internal_key: str, transport: httpx.BaseTransport | None = None):
        self._key = internal_key
        self._client = httpx.Client(base_url=base_url.rstrip("/"), timeout=2.0, transport=transport)

    def report(self, incident: dict[str, Any], request_id: str) -> bool:
        headers = {"X-Internal-Key": self._key, "X-Request-Id": request_id}
        try:
            response = self._client.post("/internal/incidents", json=incident, headers=headers)
        except Exception as exc:
            log.warning("request_id=%s incident not reported: %s", request_id, type(exc).__name__)
            return False
        if response.status_code not in (200, 201):
            log.warning("request_id=%s incident rejected by security: status=%s", request_id, response.status_code)
            return False
        return True

    def close(self) -> None:
        self._client.close()


def report_incident(
    client: SecurityClient,
    *,
    user_id: str,
    source: str,
    screening: Screening,
    request_id: str,
    claim_id: str | None = None,
    submission_id: str | None = None,
    requirement_code: str | None = None,
) -> bool:
    """Report one screening hit (IncidentIn, 02 §10). The snippet is redacted again (04 §6.8) before it leaves rag.
    Never raises."""
    try:
        incident = {
            "user_id": user_id,
            "source": source,
            "patterns": screening.patterns,
            "claim_id": claim_id,
            "submission_id": submission_id,
            "requirement_code": requirement_code,
            "snippet": redact(screening.snippet)[0][:SNIPPET_MAX],
        }
        return client.report(incident, request_id)
    except Exception as exc:
        log.warning("request_id=%s incident not reported: %s", request_id, type(exc).__name__)
        return False
