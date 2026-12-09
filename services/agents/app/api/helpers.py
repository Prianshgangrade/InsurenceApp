"""The claim filing helper and the plan advisor (02 §11.1). CLIENT only; nothing is stored."""

from typing import Any

from fastapi import APIRouter, Request

from app.deps import Client
from app.schemas import ClaimDraftIn, PlanAdviceIn

router = APIRouter()


@router.post("/agents/claim-helper/drafts")
def draft_claim(body: ClaimDraftIn, user: Client, request: Request) -> dict[str, Any]:
    helpers = request.app.state.client_agents
    return helpers.draft_claim(user.id, body.message, body.policy_id, request.state.request_id)


@router.post("/agents/plan-advisor/advice")
def plan_advice(body: PlanAdviceIn, user: Client, request: Request) -> dict[str, Any]:
    helpers = request.app.state.client_agents
    return helpers.advise(user.id, body.message, body.product_type, request.state.request_id)
