"""Admin reads of cached assessments (02 §3; RBAC 04 §5: ADMIN only, CLIENT -> 403)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query

from app.deps import UUID_PATTERN, Repo, require_admin
from app.domain.assessment import matches
from app.errors import ApiError
from app.schemas import AssessmentOut, AssessmentPage, Decision, ProductType, RiskTier

router = APIRouter(dependencies=[Depends(require_admin)])  # role check runs before param validation (02 §0 order)


@router.get("/underwriting/assessments", response_model=AssessmentPage)
async def list_assessments(
    repo: Repo,
    decision: Annotated[Decision | None, Query()] = None,
    risk_tier: Annotated[RiskTier | None, Query()] = None,
    product_type: Annotated[ProductType | None, Query()] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict:
    docs = await repo.recent()  # newest first, at most the 1000 most recent, expired members skipped + removed
    selected = [d for d in docs if matches(d, decision=decision, risk_tier=risk_tier, product_type=product_type)]
    start = (page - 1) * page_size
    return {"items": selected[start : start + page_size], "page": page, "page_size": page_size, "total": len(selected)}


@router.get("/underwriting/assessments/{assessment_id}", response_model=AssessmentOut)
async def get_assessment(assessment_id: Annotated[str, Path(pattern=UUID_PATTERN)], repo: Repo) -> dict:
    doc = await repo.get(assessment_id)
    if doc is None:  # unknown or TTL-expired
        raise ApiError(404, "NOT_FOUND", "Assessment not found")
    return doc
