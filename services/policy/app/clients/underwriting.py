"""Call A (01 §4): Policy -> Underwriting `POST /internal/assessments` (02 §3). FAIL-FAST: on failure no quote is
persisted. Underwriting's 422 is relayed unchanged (01 §3); every other non-201 is a 502."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from app.clients.base import PeerClient, is_error_envelope
from app.errors import RelayedError

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"


class AssessmentIn(BaseModel):
    """The parts of the 02 §3 Assessment that Policy persists, shape-checked (other keys are ignored)."""

    model_config = ConfigDict(extra="ignore", strict=True)

    id: Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
    risk_score: Annotated[int, Field(ge=0, le=100)]
    risk_tier: Literal["LOW", "MEDIUM", "HIGH", "VERY_HIGH"]
    decision: Literal["APPROVED", "DECLINED"]
    annual_premium_inr: Annotated[int, Field(ge=1)] | None

    @model_validator(mode="after")
    def _premium_iff_approved(self) -> "AssessmentIn":
        if (self.decision == "DECLINED") != (self.annual_premium_inr is None):
            raise ValueError("annual_premium_inr must be null iff decision is DECLINED")
        return self


class UnderwritingClient(PeerClient):
    peer = "underwriting"

    def assess(self, quote_input: dict[str, Any], requested_by_user_id: str, request_id: str) -> dict[str, Any]:
        payload = {**quote_input, "requested_by_user_id": requested_by_user_id}
        response = self._request("POST", "/internal/assessments", request_id=request_id, json=payload)
        if response.status_code == 422:
            body = self._json(response, request_id)
            if is_error_envelope(body):
                raise RelayedError(422, body)
            raise self._unexpected(response, request_id)
        if response.status_code not in (200, 201):
            raise self._unexpected(response, request_id)
        try:
            return AssessmentIn.model_validate(self._json(response, request_id)).model_dump()
        except ValidationError:
            raise self._unexpected(response, request_id) from None
