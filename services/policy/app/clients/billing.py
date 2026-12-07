"""Call B (01 §4): Policy -> Billing `POST /internal/invoices` and `POST /internal/invoices/void` (02 §5).

- create_invoice: FAIL-FAST (nothing persisted on failure). 201 new / 200 existing (idempotent on policy_id).
- void_invoice: FAIL-FAST (policy not cancelled on failure). 409 INVOICE_ALREADY_PAID is relayed unchanged; any
  other 4xx (incl. 404) is a contract bug -> 502 (01 §3).
"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from app.clients.base import PeerClient, is_error_envelope
from app.clients.underwriting import UUID_PATTERN
from app.errors import RelayedError

_Uuid = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]


class InvoiceIn(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)

    id: _Uuid
    policy_id: _Uuid
    amount_inr: Annotated[int, Field(ge=0)]
    status: Literal["OPEN", "PAID", "VOID"]


class BillingClient(PeerClient):
    peer = "billing"

    def _invoice(self, response: Any, request_id: str, policy_id: str) -> dict[str, Any]:
        try:
            invoice = InvoiceIn.model_validate(self._json(response, request_id)).model_dump()
        except ValidationError:
            raise self._unexpected(response, request_id) from None
        if invoice["policy_id"] != policy_id:
            raise self._unexpected(response, request_id)
        return invoice

    def create_invoice(self, policy_id: str, owner_user_id: str, amount_inr: int, request_id: str) -> dict[str, Any]:
        payload = {"policy_id": policy_id, "owner_user_id": owner_user_id, "amount_inr": amount_inr}
        response = self._request("POST", "/internal/invoices", request_id=request_id, json=payload)
        if response.status_code not in (200, 201):
            raise self._unexpected(response, request_id)
        return self._invoice(response, request_id, policy_id)

    def void_invoice(self, policy_id: str, request_id: str) -> dict[str, Any]:
        response = self._request(
            "POST", "/internal/invoices/void", request_id=request_id, json={"policy_id": policy_id}
        )
        if response.status_code == 409:
            body = self._json(response, request_id)
            if is_error_envelope(body) and body["error"]["code"] == "INVOICE_ALREADY_PAID":
                raise RelayedError(409, body)
            raise self._unexpected(response, request_id)
        if response.status_code != 200:
            raise self._unexpected(response, request_id)
        invoice = self._invoice(response, request_id, policy_id)
        if invoice["status"] != "VOID":
            raise self._unexpected(response, request_id)
        return invoice
