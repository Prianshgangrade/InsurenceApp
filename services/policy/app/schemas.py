"""Strict request schemas for 02 §2 (unknown fields -> 422, no type coercion). QuoteInput is validated by the pure
rules in app/domain/quote_rules.py (04 §1.1). Responses are built by app/domain/serialize.py."""

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator

from app.deps import EMPTY, UUID_PATTERN
from app.domain.timeutil import to_utc
from app.errors import pydantic_details, validation_error

Uuid = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
ProductType = Literal["AUTO", "HEALTH", "HOME"]
QuoteStatus = Literal["QUOTED", "DECLINED", "CONVERTED", "EXPIRED"]
PolicyStatus = Literal["PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CreatePolicyIn(_Strict):
    quote_id: Uuid


class CancelPolicyIn(_Strict):
    reason: Annotated[str, StringConstraints(max_length=500)] | None = None


class ActivateIn(_Strict):
    invoice_id: Uuid
    paid_at: str  # ISODateTime; parsed below

    @field_validator("paid_at")
    @classmethod
    def _iso_instant(cls, value: str) -> str:
        """Lenient on input (any ISO-8601 instant WITH an offset, e.g. ...Z or +05:30), strict on output."""
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            raise ValueError("must be an ISO-8601 datetime, e.g. 2026-12-01T10:15:30.123Z") from None
        if parsed.tzinfo is None or "T" not in value:
            raise ValueError("must be an ISO-8601 datetime with a UTC offset, e.g. 2026-12-01T10:15:30.123Z")
        return value

    @property
    def paid_at_utc(self) -> datetime:
        return to_utc(datetime.fromisoformat(self.paid_at))


def parse_body[M: BaseModel](model: type[M], data: Any, *, empty_ok: bool = False) -> M:
    """Validate a parsed JSON body against `model`; failures -> 422 VALIDATION_ERROR with details."""
    if data is EMPTY:
        if not empty_ok:
            raise validation_error([{"field": "body", "issue": "required"}])
        data = {}
    if not isinstance(data, dict):
        raise validation_error([{"field": "body", "issue": "must be a JSON object"}])
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        raise validation_error(pydantic_details(exc.errors())) from None


# ---- plan catalog (02 section 2.1) -------------------------------------------------------------------------------
PlanStatus = Literal["ACTIVE", "ARCHIVED"]
TAG_PATTERN = r"^[a-z0-9-]{2,24}$"
Tag = Annotated[str, StringConstraints(pattern=TAG_PATTERN)]
ListItem = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=120)]


def _unique(values: list[str]) -> list[str]:
    if len(set(values)) != len(values):
        raise ValueError("must not contain duplicates")
    return values


class PlanInput(_Strict):
    product_type: ProductType
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=80)]
    tagline: Annotated[str, StringConstraints(max_length=120)]
    description: Annotated[str, StringConstraints(max_length=1000)]
    min_coverage_inr: Annotated[int, Field(ge=1)]
    max_coverage_inr: Annotated[int, Field(ge=1)]
    indicative_rate_bps: Annotated[int, Field(ge=10, le=2000)]
    benefits: Annotated[list[ListItem], Field(max_length=12)]
    exclusions: Annotated[list[ListItem], Field(max_length=12)]
    tags: Annotated[list[Tag], Field(max_length=8)]

    @field_validator("tags")
    @classmethod
    def _unique_tags(cls, value: list[str]) -> list[str]:
        return _unique(value)


class RequirementsIn(_Strict):
    product_type: ProductType
    desired_coverage_inr: Annotated[int, Field(ge=1)]
    max_annual_budget_inr: Annotated[int, Field(ge=1)] | None = None
    priorities: Annotated[list[Tag], Field(max_length=5)] = Field(default_factory=list)
