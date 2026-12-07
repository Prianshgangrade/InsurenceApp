"""Policies (02 §2): buy, list, stats, read, cancel. Row transitions lock the row (SELECT ... FOR UPDATE, 01 §5)."""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Path, Query

from app.deps import (
    UUID_PATTERN,
    ClientUser,
    Clock,
    PeersDep,
    Repo,
    RequestId,
    User,
    current_user,
    json_body,
    require_admin,
    require_client,
)
from app.domain import events
from app.domain.policy_rules import aggregate_stats, build_policy_row, cancel_changes, plan_cancel
from app.domain.quote_rules import check_purchasable
from app.domain.serialize import page_out, policy_out
from app.domain.timeutil import utc_date
from app.errors import not_found
from app.repo.base import PolicyFilter
from app.schemas import CancelPolicyIn, CreatePolicyIn, PolicyStatus, ProductType, parse_body

router = APIRouter()
PolicyId = Annotated[str, Path(pattern=UUID_PATTERN)]


@router.post("/policies", status_code=201)
def create_policy(
    user: ClientUser,
    payload: Annotated[Any, Depends(json_body(require_client))],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    body = parse_body(CreatePolicyIn, payload)
    now = clock()
    with repo.transaction() as tx:
        quote = tx.get_quote(body.quote_id, for_update=True)  # lock: one quote -> at most one policy
        if quote is None or quote["owner_user_id"] != user.id:
            raise not_found("Quote")
        check_purchasable(quote, now)  # 409 QUOTE_ALREADY_USED, 422 QUOTE_EXPIRED / QUOTE_DECLINED
        policy_id = str(uuid.uuid4())
        # (B) FAIL-FAST: Billing before any write; a failure rolls back and persists nothing
        invoice = peers.billing.create_invoice(policy_id, user.id, quote["annual_premium_inr"], rid)
        row = build_policy_row(policy_id, quote, invoice["id"], now)
        tx.insert_policy(row)
        tx.set_quote_status(quote["id"], "CONVERTED")
    peers.notify.emit(events.policy_created(row, user.id, user.role), rid)
    return policy_out(row, utc_date(now))


@router.get("/policies")
def list_policies(
    user: User,
    repo: Repo,
    clock: Clock,
    status: Annotated[PolicyStatus | None, Query()] = None,
    product_type: Annotated[ProductType | None, Query()] = None,
    owner_user_id: Annotated[str | None, Query(pattern=UUID_PATTERN)] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    today = utc_date(clock())
    owner = owner_user_id if user.is_admin else user.id  # CLIENT: filter ignored, forced to self (02 §0)
    flt = PolicyFilter(today=today, owner_user_id=owner, status=status, product_type=product_type)
    with repo.transaction() as tx:
        rows, total = tx.list_policies(flt, page, page_size)
    return page_out([policy_out(r, today) for r in rows], page, page_size, total)


# Static path registered before the /{id} route (02 §0).
@router.get("/policies/stats", dependencies=[Depends(require_admin)])
def policy_stats(repo: Repo, clock: Clock) -> dict[str, Any]:
    with repo.transaction() as tx:
        groups = tx.policy_stat_groups(utc_date(clock()))
    return aggregate_stats(groups)


@router.get("/policies/{policy_id}")
def get_policy(policy_id: PolicyId, user: User, repo: Repo, clock: Clock) -> dict[str, Any]:
    with repo.transaction() as tx:
        row = tx.get_policy(policy_id)
    if row is None or not user.can_see(row):
        raise not_found("Policy")
    return policy_out(row, utc_date(clock()))


@router.post("/policies/{policy_id}/cancel")
def cancel_policy(
    policy_id: PolicyId,
    user: User,
    payload: Annotated[Any, Depends(json_body(current_user))],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    body = parse_body(CancelPolicyIn, payload, empty_ok=True)
    now = clock()
    today = utc_date(now)
    with repo.transaction() as tx:
        policy = tx.get_policy(policy_id, for_update=True)
        if policy is None or not user.can_see(policy):
            raise not_found("Policy")
        plan = plan_cancel(policy, today)  # 409 INVALID_STATE_TRANSITION from CANCELLED / EXPIRED
        if plan.void_invoice:  # (B) FAIL-FAST: Billing 409 INVOICE_ALREADY_PAID relayed, policy not cancelled
            peers.billing.void_invoice(policy["id"], rid)
        updated = tx.update_policy(policy["id"], cancel_changes(body.reason, now))
    peers.notify.emit(events.policy_cancelled(updated, plan.from_status, user.id, user.role), rid)
    return policy_out(updated, today)
