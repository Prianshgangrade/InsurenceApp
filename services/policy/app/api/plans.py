"""Plan catalog and recommendation (02 section 2.1, 04 section 7). ADMIN manages plans; CLIENT only sees ACTIVE ones.
Plan changes lock the row (SELECT ... FOR UPDATE) and emit their event only on an actual change (01 section 5)."""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Path, Query

from app.deps import (
    UUID_PATTERN,
    AdminUser,
    Clock,
    PeersDep,
    Repo,
    RequestId,
    User,
    current_user,
    json_body,
    require_admin,
)
from app.domain import events
from app.domain.plans import new_plan_row, recommend, validate_desired_coverage, validate_plan_ranges
from app.domain.serialize import page_out, plan_out
from app.errors import ApiError, not_found, validation_error
from app.repo.base import PlanFilter, PlanNameTaken
from app.schemas import PlanInput, PlanStatus, ProductType, RequirementsIn, parse_body

router = APIRouter()
PlanId = Annotated[str, Path(pattern=UUID_PATTERN)]
PLAN_FIELDS = (
    "product_type",
    "name",
    "tagline",
    "description",
    "min_coverage_inr",
    "max_coverage_inr",
    "indicative_rate_bps",
    "benefits",
    "exclusions",
    "tags",
)


def _name_taken() -> ApiError:
    return ApiError(409, "PLAN_NAME_TAKEN", "A plan with this name already exists for this product")


def _parse_plan(payload: Any) -> dict[str, Any]:
    data = parse_body(PlanInput, payload).model_dump()
    details = validate_plan_ranges(data["product_type"], data["min_coverage_inr"], data["max_coverage_inr"])
    if details:
        raise validation_error(details)
    return data


@router.get("/plans")
def list_plans(
    user: User,
    repo: Repo,
    product_type: Annotated[ProductType | None, Query()] = None,
    q: Annotated[str | None, Query(max_length=100)] = None,
    tag: Annotated[str | None, Query(min_length=1, max_length=24)] = None,
    status: Annotated[PlanStatus | None, Query()] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    flt = PlanFilter(
        product_type=product_type,
        status=status if user.is_admin else "ACTIVE",  # CLIENT: `status` ignored, ACTIVE only (04 section 7)
        q=q.strip() if q and q.strip() else None,
        tag=tag.lower() if tag else None,
    )
    with repo.transaction() as tx:
        rows, total = tx.list_plans(flt, page, page_size)
    return page_out([plan_out(r) for r in rows], page, page_size, total)


# Static path registered before the /{id} route (02 section 0).
@router.post("/plans/recommend")
def recommend_plans(
    payload: Annotated[Any, Depends(json_body(current_user))],
    repo: Repo,
) -> dict[str, Any]:
    body = parse_body(RequirementsIn, payload)
    details = validate_desired_coverage(body.product_type, body.desired_coverage_inr)
    if details:
        raise validation_error(details)
    requirements = {
        "product_type": body.product_type,
        "desired_coverage_inr": body.desired_coverage_inr,
        "max_annual_budget_inr": body.max_annual_budget_inr,
        "priorities": list(dict.fromkeys(body.priorities)),
    }
    with repo.transaction() as tx:
        plans = tx.list_active_plans(body.product_type)
    return recommend(requirements, plans)


@router.post("/plans", status_code=201)
def create_plan(
    user: AdminUser,
    payload: Annotated[Any, Depends(json_body(require_admin))],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    data = _parse_plan(payload)
    row = new_plan_row(str(uuid.uuid4()), data, clock())
    try:
        with repo.transaction() as tx:
            if tx.plan_name_taken(row["product_type"], row["name"]):
                raise _name_taken()
            tx.insert_plan(row)
    except PlanNameTaken:  # lost a race on the unique index
        raise _name_taken() from None
    peers.notify.emit(events.plan_event("PLAN_CREATED", row, user.id, user.role), rid)
    return plan_out(row)


@router.get("/plans/{plan_id}")
def get_plan(plan_id: PlanId, user: User, repo: Repo) -> dict[str, Any]:
    with repo.transaction() as tx:
        row = tx.get_plan(plan_id)
    if row is None or (not user.is_admin and row["status"] != "ACTIVE"):
        raise not_found("Plan")
    return plan_out(row)


@router.put("/plans/{plan_id}")
def update_plan(
    plan_id: PlanId,
    user: AdminUser,
    payload: Annotated[Any, Depends(json_body(require_admin))],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    data = _parse_plan(payload)
    try:
        with repo.transaction() as tx:
            row = tx.get_plan(plan_id, for_update=True)
            if row is None:
                raise not_found("Plan")
            changes = {k: v for k, v in data.items() if row[k] != v}
            if not changes:  # identical replay: nothing changes, no event
                return plan_out(row)
            if ("name" in changes or "product_type" in changes) and tx.plan_name_taken(
                data["product_type"], data["name"], exclude_id=plan_id
            ):
                raise _name_taken()
            updated = tx.update_plan(plan_id, {**changes, "updated_at": clock()})
    except PlanNameTaken:
        raise _name_taken() from None
    peers.notify.emit(events.plan_event("PLAN_UPDATED", updated, user.id, user.role), rid)
    return plan_out(updated)


def _set_status(
    plan_id: str, target: str, event_type: str, user: AdminUser, repo: Any, peers: Any, clock: Any, rid: str
):
    with repo.transaction() as tx:
        row = tx.get_plan(plan_id, for_update=True)
        if row is None:
            raise not_found("Plan")
        if row["status"] == target:  # idempotent: no change, no event
            return plan_out(row)
        updated = tx.update_plan(plan_id, {"status": target, "updated_at": clock()})
    peers.notify.emit(events.plan_event(event_type, updated, user.id, user.role), rid)
    return plan_out(updated)


@router.post("/plans/{plan_id}/archive", dependencies=[Depends(json_body(require_admin))])
def archive_plan(
    plan_id: PlanId, user: AdminUser, repo: Repo, peers: PeersDep, clock: Clock, rid: RequestId
) -> dict[str, Any]:
    return _set_status(plan_id, "ARCHIVED", "PLAN_ARCHIVED", user, repo, peers, clock, rid)


@router.post("/plans/{plan_id}/restore", dependencies=[Depends(json_body(require_admin))])
def restore_plan(
    plan_id: PlanId, user: AdminUser, repo: Repo, peers: PeersDep, clock: Clock, rid: RequestId
) -> dict[str, Any]:
    return _set_status(plan_id, "ACTIVE", "PLAN_RESTORED", user, repo, peers, clock, rid)
