"""Service-to-service routes (02 §5). Never proxied by the gateway; X-Internal-Key is enforced by the middleware;
user headers are ignored. Callers: Policy (B) for invoices, Claims (E) for payouts."""

from typing import Annotated

from fastapi import APIRouter, Depends, Response

from app import service
from app.api.common import CtxDep
from app.body import json_body
from app.domain.serialize import invoice_out, payout_out
from app.schemas import CreateInvoiceIn, CreatePayoutIn, VoidInvoiceIn

router = APIRouter()


@router.post("/internal/invoices", status_code=201)
def create_invoice(
    body: Annotated[CreateInvoiceIn, Depends(json_body(CreateInvoiceIn))], ctx: CtxDep, response: Response
) -> dict:
    invoice, created = service.create_invoice(ctx, body.policy_id, body.owner_user_id, body.amount_inr)
    response.status_code = 201 if created else 200
    return invoice_out(invoice)


# Static path: registered on its own literal route, distinct from any /{id} pattern (02 §0).
@router.post("/internal/invoices/void")
def void_invoice(body: Annotated[VoidInvoiceIn, Depends(json_body(VoidInvoiceIn))], ctx: CtxDep) -> dict:
    return invoice_out(service.void_invoice(ctx, body.policy_id))


@router.post("/internal/payouts", status_code=201)
def create_payout(
    body: Annotated[CreatePayoutIn, Depends(json_body(CreatePayoutIn))], ctx: CtxDep, response: Response
) -> dict:
    payout, created = service.create_payout(ctx, body.claim_id, body.policy_id, body.owner_user_id, body.amount_inr)
    response.status_code = 201 if created else 200
    return payout_out(payout)
