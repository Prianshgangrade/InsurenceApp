"""Wire input schemas for 02 §5. Inputs are strict (no coercion: 100.5 or "6000" is not a rupee amount; unknown
fields rejected) -> 422 VALIDATION_ERROR with details. Outputs are built by app/domain/serialize.py."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.deps import UUID_PATTERN
from app.domain.rules import TOKEN_PATTERN

Uuid = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
MAX_BIGINT = 2**63 - 1
Rupees = Annotated[int, Field(ge=1, le=MAX_BIGINT)]  # amount_inr >= 1 (02 §5), fits BIGINT (03 §5)

InvoiceStatus = Literal["OPEN", "PAID", "VOID"]
PayoutStatus = Literal["PENDING", "PAID"]
Account = Literal["CASH", "PREMIUM_REVENUE", "CLAIMS_EXPENSE"]
RefType = Literal["INVOICE", "PAYOUT"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CreateInvoiceIn(_Strict):
    policy_id: Uuid
    owner_user_id: Uuid
    amount_inr: Rupees


class VoidInvoiceIn(_Strict):
    policy_id: Uuid


class CreatePayoutIn(_Strict):
    claim_id: Uuid
    policy_id: Uuid
    owner_user_id: Uuid
    amount_inr: Rupees


class PaymentMethodIn(_Strict):
    type: Literal["CARD"]
    token: Annotated[str, StringConstraints(pattern=TOKEN_PATTERN)]


class PayInvoiceIn(_Strict):
    payment_method: PaymentMethodIn


class EmptyIn(_Strict):
    """Disburse takes an empty body or `{}`; any field is unknown -> 422."""
