"""ADMIN-only views (02 §5): the ledger (seq desc) and the billing summary (04 §4)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app import service
from app.api.common import CtxDep, PageQuery, PageSizeQuery, UuidQuery
from app.deps import require_admin
from app.domain.serialize import ledger_out, page_out
from app.repo.base import LedgerFilter
from app.schemas import Account, RefType

router = APIRouter(dependencies=[Depends(require_admin)])  # role check runs before any param validation


@router.get("/billing/ledger")
def list_ledger(
    ctx: CtxDep,
    account: Annotated[Account | None, Query()] = None,
    ref_type: Annotated[RefType | None, Query()] = None,
    ref_id: UuidQuery = None,
    page: PageQuery = 1,
    page_size: PageSizeQuery = 20,
) -> dict:
    flt = LedgerFilter(account=account, ref_type=ref_type, ref_id=ref_id)
    rows, total = service.list_ledger(ctx, flt, page, page_size)
    return page_out([ledger_out(r) for r in rows], page, page_size, total)


@router.get("/billing/summary")
def billing_summary(ctx: CtxDep) -> dict:
    return service.billing_summary(ctx)
