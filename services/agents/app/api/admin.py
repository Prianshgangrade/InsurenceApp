"""Fraud watch, the admin copilot and the security analyst (02 §11.2). ADMIN only."""

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Path, Query, Request

from app.deps import UUID_PATTERN, Admin
from app.domain.copilot import LIMITS_INR
from app.errors import ApiError

router = APIRouter()
Page = Annotated[int, Query(ge=1)]
PageSize = Annotated[int, Query(ge=1, le=100)]


@router.get("/agents/fraud/reports")
def list_reports(
    _: Admin, request: Request, level: Annotated[Literal["LOW", "MEDIUM", "HIGH"] | None, Query()] = None,
    page: Page = 1, page_size: PageSize = 20,
) -> dict[str, Any]:  # fmt: skip
    items, total = request.app.state.store.list_reports(level, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total}


@router.get("/agents/fraud/reports/{claim_id}")
def get_report(claim_id: Annotated[str, Path(pattern=UUID_PATTERN)], _: Admin, request: Request) -> dict[str, Any]:
    report = request.app.state.store.get_report(claim_id)
    if report is None:
        raise ApiError(404, "NOT_FOUND", "No fraud report for this claim yet")
    return report


@router.post("/agents/fraud/reports/{claim_id}/scan")
def scan(claim_id: Annotated[str, Path(pattern=UUID_PATTERN)], user: Admin, request: Request) -> dict[str, Any]:
    return request.app.state.admin_agents.scan_one(user.id, claim_id, request.state.request_id)


@router.get("/agents/copilot")
def copilot_status(_: Admin, request: Request) -> dict[str, Any]:
    return {"enabled": request.app.state.admin_agents.copilot_enabled, "limits_inr": dict(LIMITS_INR)}


@router.post("/agents/copilot/run")
def copilot_run(_: Admin, request: Request) -> dict[str, Any]:
    return request.app.state.admin_agents.run(request.state.request_id)


@router.get("/agents/copilot/decisions")
def list_decisions(
    _: Admin, request: Request,
    decision: Annotated[Literal["AUTO_APPROVED", "LEFT_FOR_ADMIN"] | None, Query()] = None,
    page: Page = 1, page_size: PageSize = 20,
) -> dict[str, Any]:  # fmt: skip
    items, total = request.app.state.store.list_decisions(decision, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total}


@router.get("/agents/security-analyst/suggestions")
def suggestions(user: Admin, request: Request) -> dict[str, Any]:
    return request.app.state.admin_agents.suggestions(user.id, request.state.request_id)
