"""Wire schemas for 02 §3. Inputs are strict (no coercion, unknown fields rejected -> 422); outputs are exact.

Product-dependent rules (coverage range, deductible cap, exact `risk_attributes` keys) live in the pure
`app.domain.rules.validate_quote_input`, because they depend on `product_type`.
"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints

from app.deps import UUID_PATTERN

Uuid = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
ProductType = Literal["AUTO", "HEALTH", "HOME"]
RiskTier = Literal["LOW", "MEDIUM", "HIGH", "VERY_HIGH"]
Decision = Literal["APPROVED", "DECLINED"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class AssessmentRequest(_Strict):
    """`AssessmentRequest extends QuoteInput { requested_by_user_id }` (02 §3)."""

    product_type: ProductType
    applicant_age: int
    prior_claims_count: int
    coverage_amount_inr: int
    deductible_inr: int
    risk_attributes: dict[str, Any]
    requested_by_user_id: Uuid


class QuoteInputOut(BaseModel):
    product_type: ProductType
    applicant_age: int
    prior_claims_count: int
    coverage_amount_inr: int
    deductible_inr: int
    risk_attributes: dict[str, Any]


class FactorOut(BaseModel):
    code: str
    points: int


class PremiumBreakdownOut(BaseModel):
    base_rate_bps: int
    tier_multiplier_bps: int
    deductible_factor_bps: int


class AssessmentOut(BaseModel):
    id: str
    requested_by_user_id: str
    input: QuoteInputOut
    risk_score: int
    risk_tier: RiskTier
    decision: Decision
    factors: list[FactorOut]
    annual_premium_inr: int | None
    premium_breakdown: PremiumBreakdownOut | None
    created_at: str


class AssessmentPage(BaseModel):
    items: list[AssessmentOut]
    page: int
    page_size: int
    total: int
