"""POST /internal/assessments - Policy -> Underwriting (call A, 01 §4). Service-to-service only: X-Internal-Key is
enforced by the middleware and user headers are ignored. Thin: validate -> pure scoring -> store."""

import uuid

from fastapi import APIRouter

from app.deps import Clock, Repo
from app.domain.assessment import build_assessment
from app.domain.rules import validate_quote_input
from app.domain.timeutil import epoch_ms
from app.errors import ApiError
from app.schemas import AssessmentOut, AssessmentRequest

router = APIRouter()


@router.post("/internal/assessments", status_code=201, response_model=AssessmentOut)
async def create_assessment(body: AssessmentRequest, repo: Repo, clock: Clock) -> dict:
    request = body.model_dump()
    issues = validate_quote_input(request)
    if issues:
        raise ApiError(422, "VALIDATION_ERROR", "Request validation failed", issues)
    now = clock()
    doc = build_assessment(request, assessment_id=str(uuid.uuid4()), now=now)
    await repo.save(doc, epoch_ms(now))
    return doc
