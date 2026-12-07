"""Invoices (02 §5): list/read = CLIENT own, ADMIN all; pay = CLIENT own only (04 §5)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app import service
from app.api.common import CtxDep, IdPath, PageQuery, PageSizeQuery, UuidQuery
from app.body import json_body
from app.deps import ClientUser, User
from app.domain.serialize import invoice_out, page_out, payment_out
from app.repo.base import InvoiceFilter
from app.schemas import InvoiceStatus, PayInvoiceIn

router = APIRouter()


@router.get("/billing/invoices")
def list_invoices(
    user: User,
    ctx: CtxDep,
    status: Annotated[InvoiceStatus | None, Query()] = None,
    policy_id: UuidQuery = None,
    page: PageQuery = 1,
    page_size: PageSizeQuery = 20,
) -> dict:
    rows, total = service.list_invoices(ctx, user, InvoiceFilter(status=status, policy_id=policy_id), page, page_size)
    return page_out([invoice_out(r) for r in rows], page, page_size, total)


@router.get("/billing/invoices/{invoice_id}")
def get_invoice(user: User, invoice_id: IdPath, ctx: CtxDep) -> dict:
    return invoice_out(service.get_invoice(ctx, user, invoice_id))


@router.post("/billing/invoices/{invoice_id}/pay")
def pay_invoice(
    user: ClientUser,  # role first: 403 beats 400/422 (02 §0)
    body: Annotated[PayInvoiceIn, Depends(json_body(PayInvoiceIn))],
    invoice_id: IdPath,
    ctx: CtxDep,
) -> dict:
    invoice, payment = service.pay_invoice(ctx, user, invoice_id, body.payment_method.token)
    return {"invoice": invoice_out(invoice), "payment": payment_out(payment)}
