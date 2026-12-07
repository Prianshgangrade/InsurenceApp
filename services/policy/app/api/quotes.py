"""Quotes (02 §2): POST /quotes (CLIENT), GET /quotes and GET /quotes/{id} (CLIENT own, ADMIN all)."""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Path, Query

from app.deps import UUID_PATTERN, ClientUser, Clock, PeersDep, Repo, RequestId, User, json_body, require_client
from app.domain import events
from app.domain.quote_rules import build_quote_row, validate_quote_input
from app.domain.serialize import page_out, quote_out
from app.errors import not_found, validation_error
from app.repo.base import QuoteFilter
from app.schemas import ProductType, QuoteStatus

router = APIRouter()


@router.post("/quotes", status_code=201)
def create_quote(
    user: ClientUser,
    payload: Annotated[Any, Depends(json_body(require_client))],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    if issues := validate_quote_input(payload):  # full 04 §1.1 rules BEFORE any Underwriting call
        raise validation_error(issues)
    assessment = peers.underwriting.assess(dict(payload), user.id, rid)  # (A) FAIL-FAST: nothing persisted yet
    now = clock()
    row = build_quote_row(str(uuid.uuid4()), user.id, payload, assessment, now)
    with repo.transaction() as tx:
        tx.insert_quote(row)
    peers.notify.emit(events.quote_created(row, user.id, user.role), rid)
    return quote_out(row, now)


@router.get("/quotes")
def list_quotes(
    user: User,
    repo: Repo,
    clock: Clock,
    status: Annotated[QuoteStatus | None, Query()] = None,
    product_type: Annotated[ProductType | None, Query()] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    now = clock()
    flt = QuoteFilter(
        now=now, owner_user_id=None if user.is_admin else user.id, status=status, product_type=product_type
    )
    with repo.transaction() as tx:
        rows, total = tx.list_quotes(flt, page, page_size)
    return page_out([quote_out(r, now) for r in rows], page, page_size, total)


@router.get("/quotes/{quote_id}")
def get_quote(
    quote_id: Annotated[str, Path(pattern=UUID_PATTERN)], user: User, repo: Repo, clock: Clock
) -> dict[str, Any]:
    with repo.transaction() as tx:
        row = tx.get_quote(quote_id)
    if row is None or not user.can_see(row):  # not own -> 404, never leak existence
        raise not_found("Quote")
    return quote_out(row, clock())
