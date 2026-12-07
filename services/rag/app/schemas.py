"""Request bodies (02 §8). Strict types, unknown fields rejected (-> 422 VALIDATION_ERROR)."""

import re
from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from app.deps import UUID_PATTERN

ProductType = Literal["AUTO", "HEALTH", "HOME"]
DocType = Literal["POLICY_CLAUSE", "CLAIM_NARRATIVE", "CLAIM_SOP"]
Visibility = Literal["PUBLIC", "OWNER", "ADMIN"]
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class RagQueryIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)]
    policy_plan_id: ProductType | None = None


ClaimType = Literal["ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"]
Uuid = Annotated[str, Field(pattern=UUID_PATTERN)]


def _check_date(v: str) -> str:
    if not _DATE_RE.match(v):
        raise ValueError("must be YYYY-MM-DD")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise ValueError("not a real calendar date") from None
    return v


class SubmissionIn(BaseModel):
    """POST /rag/claim-submissions (02 §8.1)."""

    model_config = ConfigDict(extra="forbid", strict=True)

    policy_id: Uuid
    claim_type: ClaimType
    incident_date: str

    @field_validator("incident_date")
    @classmethod
    def _valid_incident_date(cls, v: str) -> str:
        return _check_date(v)


class AssessmentIn(BaseModel):
    """POST /internal/claim-assessments (02 §8.1): the claim facts Claims sends to Rag (call K)."""

    model_config = ConfigDict(extra="forbid", strict=True)

    claim_id: Uuid
    owner_user_id: Uuid
    policy_id: Uuid
    submission_id: Uuid | None = None
    claim_type: ClaimType
    incident_date: str
    description: Annotated[str, Field(min_length=1, max_length=2000)]
    claimed_amount_inr: Annotated[int, Field(ge=1)]
    max_payable_inr: Annotated[int, Field(ge=0)]

    @field_validator("incident_date")
    @classmethod
    def _valid_incident_date(cls, v: str) -> str:
        return _check_date(v)


class DocumentIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    doc_id: Annotated[str, Field(pattern=UUID_PATTERN)] | None = None
    doc_type: DocType
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    policy_plan_id: ProductType | None
    version: Annotated[int, Field(ge=1)]
    effective_date: str
    visibility_role: Visibility
    owner_user_id: Annotated[str, Field(pattern=UUID_PATTERN)] | None
    content: Annotated[str, Field(min_length=20, max_length=200_000)] | None = None
    blob_name: Annotated[str, Field(min_length=1, max_length=500, pattern=r"^[A-Za-z0-9._ /-]+$")] | None = None

    @field_validator("effective_date")
    @classmethod
    def _valid_date(cls, v: str) -> str:
        if not _DATE_RE.match(v):
            raise ValueError("must be YYYY-MM-DD")
        try:
            date.fromisoformat(v)
        except ValueError:
            raise ValueError("not a real calendar date") from None
        return v

    @field_validator("blob_name")
    @classmethod
    def _safe_blob_name(cls, v: str | None) -> str | None:
        if v is not None and (".." in v or v.startswith("/")):
            raise ValueError("must be a relative blob name without '..'")
        return v
