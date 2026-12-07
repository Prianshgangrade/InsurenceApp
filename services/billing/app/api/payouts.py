"""Payouts (02 §5): list/read = CLIENT own, ADMIN all; disburse = ADMIN only (04 §5)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app import service
from app.api.common import CtxDep, IdPath, PageQuery, PageSizeQuery, UuidQuery
from app.body import optional_json_body
from app.deps import AdminUser, User
from app.domain.serialize import page_out, payout_out
from app.repo.base import PayoutFilter
from app.schemas import EmptyIn, PayoutStatus

router = APIRouter()


@router.get("/billing/payouts")
def list_payouts(
    user: User,
    ctx: CtxDep,
    status: Annotated[PayoutStatus | None, Query()] = None,
    claim_id: UuidQuery = None,
    page: PageQuery = 1,
    page_size: PageSizeQuery = 20,
) -> dict:
    rows, total = service.list_payouts(ctx, user, PayoutFilter(status=status, claim_id=claim_id), page, page_size)
    return page_out([payout_out(r) for r in rows], page, page_size, total)


@router.get("/billing/payouts/{payout_id}")
def get_payout(user: User, payout_id: IdPath, ctx: CtxDep) -> dict:
    return payout_out(service.get_payout(ctx, user, payout_id))


@router.post("/billing/payouts/{payout_id}/disburse")
def disburse_payout(
    user: AdminUser,  # role first: 403 beats 400/422 (02 §0)
    _body: Annotated[EmptyIn, Depends(optional_json_body(EmptyIn))],
    payout_id: IdPath,
    ctx: CtxDep,
) -> dict:
    return payout_out(service.disburse_payout(ctx, user, payout_id))
