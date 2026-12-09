"""Use-case orchestration: transactions + peer calls + events. Decisions come from the pure functions in
app/domain; HTTP handlers in app/api only parse input and call these.

Consistency (01 §5):
- pay / disburse are COMMIT-THEN-SYNC: the row is locked (`FOR UPDATE`), the state change + payment + ledger pair
  commit in ONE transaction, THEN the peer's idempotent internal endpoint is called, THEN the `*_synced` flag is
  set. A failed sync answers 502/504 and keeps the commit; re-calling the public endpoint resumes only the sync.
- events are BEST-EFFORT, emitted after the commit, only on actual state changes (never on replays).
"""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from app.clients.peers import Peers
from app.deps import CurrentUser
from app.domain import events
from app.domain.ledger import postings
from app.domain.rules import (
    DisburseAction,
    PayAction,
    VoidAction,
    decide_disburse,
    decide_pay,
    decide_void,
    new_invoice,
    new_payment,
    new_payout,
)
from app.domain.summary import summarize
from app.domain.timeutil import to_iso
from app.errors import ApiError
from app.repo.base import InvoiceFilter, LedgerFilter, PayoutFilter, Repository, Row


def new_id() -> str:
    return str(uuid.uuid4())


@dataclass(frozen=True)
class Ctx:
    repo: Repository
    peers: Peers
    clock: Callable[[], datetime]
    request_id: str

    def emit(self, event: dict[str, Any]) -> None:
        self.peers.notify.emit(event, self.request_id)


def _not_found(what: str) -> ApiError:
    return ApiError(404, "NOT_FOUND", f"{what} not found")


def _visible(row: Row | None, user: CurrentUser) -> bool:
    """CLIENT sees only own rows; a foreign row is indistinguishable from a missing one (404)."""
    return row is not None and (user.is_admin or row["owner_user_id"] == user.id)


# ---- internal: invoices (call B from Policy) ---------------------------------------------------------------------
def create_invoice(ctx: Ctx, policy_id: str, owner_user_id: str, amount_inr: int) -> tuple[Row, bool]:
    """-> (invoice, created). Idempotent on policy_id: an existing invoice is returned unchanged (200)."""
    with ctx.repo.transaction() as tx:
        existing = tx.get_invoice_by_policy(policy_id)
        if existing is not None:
            return existing, False
        row = new_invoice(policy_id, owner_user_id, amount_inr, now=ctx.clock(), new_id=new_id)
        if not tx.insert_invoice(row):  # lost a concurrent race on the UNIQUE(policy_id) key
            winner = tx.get_invoice_by_policy(policy_id)
            assert winner is not None
            return winner, False
    ctx.emit(events.invoice_created(row))
    return row, True


def void_invoice(ctx: Ctx, policy_id: str) -> Row:
    with ctx.repo.transaction() as tx:
        inv = tx.get_invoice_by_policy(policy_id, for_update=True)
        if inv is None:
            raise _not_found("Invoice for policy")
        if decide_void(inv["status"]) is VoidAction.VOID:
            tx.set_invoice_void(inv["id"])
            inv = {**inv, "status": "VOID"}
        return inv


def list_invoices_due(ctx: Ctx, due_on_or_before, limit: int = 500) -> list[Row]:
    with ctx.repo.transaction() as tx:
        return tx.list_open_invoices_due(due_on_or_before, limit)


# ---- public: invoices ----------------------------------------------------------------------------------------------
def list_invoices(ctx: Ctx, user: CurrentUser, flt: InvoiceFilter, page: int, page_size: int):
    if not user.is_admin:
        flt = InvoiceFilter(owner_user_id=user.id, status=flt.status, policy_id=flt.policy_id)
    with ctx.repo.transaction() as tx:
        return tx.list_invoices(flt, page, page_size)


def get_invoice(ctx: Ctx, user: CurrentUser, invoice_id: str) -> Row:
    with ctx.repo.transaction() as tx:
        inv = tx.get_invoice(invoice_id)
    if not _visible(inv, user):
        raise _not_found("Invoice")
    assert inv is not None
    return inv


def pay_invoice(ctx: Ctx, user: CurrentUser, invoice_id: str, token: str) -> tuple[Row, Row]:
    """02 §5 pay semantics. Returns (invoice, payment) or raises (404 / 409 / 402 / 502 / 504)."""
    with ctx.repo.transaction() as tx:
        inv = tx.get_invoice(invoice_id, for_update=True)
        if inv is None or inv["owner_user_id"] != user.id:  # pay is CLIENT-own only (04 §5)
            raise _not_found("Invoice")
        action = decide_pay(inv["status"], inv["policy_synced"], token)
        if action is PayAction.CHARGE:
            now = ctx.clock()
            payment = new_payment(inv, token, succeeded=True, now=now, new_id=new_id)
            tx.insert_payment(payment)
            tx.set_invoice_paid(inv["id"], now)
            tx.append_ledger(postings("INVOICE", inv["id"], inv["amount_inr"], now=now, new_id=new_id))
            inv = {**inv, "status": "PAID", "paid_at": now}
        elif action is PayAction.DECLINE:
            payment = new_payment(inv, token, succeeded=False, now=ctx.clock(), new_id=new_id)
            tx.insert_payment(payment)  # committed: the FAILED attempt is recorded even though we answer 402
        else:  # RESYNC: payment already committed by an earlier call whose Policy sync failed
            found = tx.get_succeeded_payment(inv["id"])
            if found is None:
                raise RuntimeError(f"invoice {inv['id']} is PAID without a SUCCEEDED payment")
            payment = found

    if action is PayAction.DECLINE:
        ctx.emit(events.payment_failed(inv, payment, user.id, user.role))
        raise ApiError(402, "PAYMENT_DECLINED", "Your card was declined. Please try a different card.")

    sync_error: ApiError | None = None
    try:
        ctx.peers.policy.activate(inv["policy_id"], inv["id"], to_iso(inv["paid_at"]), ctx.request_id)
    except ApiError as exc:
        sync_error = exc
    else:
        with ctx.repo.transaction() as tx:
            tx.set_invoice_synced(inv["id"])
            inv = tx.get_invoice(inv["id"]) or inv
    if action is PayAction.CHARGE:  # a state change happened in THIS call (never re-emitted on the retry)
        ctx.emit(events.payment_succeeded(inv, payment, user.id, user.role))
    if sync_error is not None:
        raise sync_error
    return inv, payment


# ---- internal: payouts (call E from Claims) ------------------------------------------------------------------------
def create_payout(ctx: Ctx, claim_id: str, policy_id: str, owner_user_id: str, amount_inr: int) -> tuple[Row, bool]:
    """-> (payout, created). Idempotent on claim_id: an existing payout is returned unchanged (200)."""
    with ctx.repo.transaction() as tx:
        existing = tx.get_payout_by_claim(claim_id)
        if existing is not None:
            return existing, False
        row = new_payout(claim_id, policy_id, owner_user_id, amount_inr, now=ctx.clock(), new_id=new_id)
        if not tx.insert_payout(row):
            winner = tx.get_payout_by_claim(claim_id)
            assert winner is not None
            return winner, False
    ctx.emit(events.payout_created(row))
    return row, True


# ---- public: payouts -----------------------------------------------------------------------------------------------
def list_payouts(ctx: Ctx, user: CurrentUser, flt: PayoutFilter, page: int, page_size: int):
    if not user.is_admin:
        flt = PayoutFilter(owner_user_id=user.id, status=flt.status, claim_id=flt.claim_id)
    with ctx.repo.transaction() as tx:
        return tx.list_payouts(flt, page, page_size)


def get_payout(ctx: Ctx, user: CurrentUser, payout_id: str) -> Row:
    with ctx.repo.transaction() as tx:
        payout = tx.get_payout(payout_id)
    if not _visible(payout, user):
        raise _not_found("Payout")
    assert payout is not None
    return payout


def disburse_payout(ctx: Ctx, user: CurrentUser, payout_id: str) -> Row:
    """02 §5 disburse semantics (ADMIN). Returns the payout or raises (404 / 409 / 502 / 504)."""
    with ctx.repo.transaction() as tx:
        payout = tx.get_payout(payout_id, for_update=True)
        if payout is None:
            raise _not_found("Payout")
        action = decide_disburse(payout["status"], payout["claim_synced"])
        if action is DisburseAction.DISBURSE:
            now = ctx.clock()
            tx.set_payout_paid(payout["id"], now)
            tx.append_ledger(postings("PAYOUT", payout["id"], payout["amount_inr"], now=now, new_id=new_id))
            payout = {**payout, "status": "PAID", "paid_at": now}

    sync_error: ApiError | None = None
    try:
        ctx.peers.claims.mark_paid(payout["claim_id"], payout["id"], to_iso(payout["paid_at"]), ctx.request_id)
    except ApiError as exc:
        sync_error = exc
    else:
        with ctx.repo.transaction() as tx:
            tx.set_payout_synced(payout["id"])
            payout = tx.get_payout(payout["id"]) or payout
    if action is DisburseAction.DISBURSE:
        ctx.emit(events.payout_disbursed(payout, user.id, user.role))
    if sync_error is not None:
        raise sync_error
    return payout


# ---- admin views ---------------------------------------------------------------------------------------------------
def list_ledger(ctx: Ctx, flt: LedgerFilter, page: int, page_size: int):
    with ctx.repo.transaction() as tx:
        return tx.list_ledger(flt, page, page_size)


def billing_summary(ctx: Ctx) -> dict[str, int]:
    with ctx.repo.transaction() as tx:
        return summarize(tx.totals())
