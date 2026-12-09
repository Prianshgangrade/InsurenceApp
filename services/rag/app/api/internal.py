"""Internal claim-assessment routes (02 §8.1). POST (call K): Claims asks for a recommendation on a filed claim; answers
202 at once and the assessment runs in the background. GET (call V): the agents service's admin pass reads it. Service
to service only (X-Internal-Key, user headers ignored)."""

from typing import Any

from fastapi import APIRouter, BackgroundTasks, Request
from fastapi.responses import JSONResponse

from app.claim_flow import accept_assessment, assessment_view, run_assessment
from app.domain.redact import redact
from app.errors import ApiError
from app.schemas import AssessmentIn

router = APIRouter()


@router.post("/internal/claim-assessments", status_code=202)
def request_assessment(body: AssessmentIn, request: Request, background: BackgroundTasks) -> dict[str, Any]:
    state = request.app.state
    req = body.model_dump()
    req["description"] = redact(req["description"])[0]  # 04 §6.8: the stored request never holds the original text
    accept_assessment(state, req)
    background.add_task(run_assessment, state, req["claim_id"], request.state.request_id)
    return {"claim_id": req["claim_id"], "state": "RUNNING"}


@router.get("/internal/claim-assessments/{claim_id}")
def read_assessment(claim_id: str, request: Request) -> JSONResponse:
    state = request.app.state
    row = state.store.get_assessment(claim_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "No assessment for this claim yet")
    return JSONResponse(assessment_view(row, state.assessor.name))
