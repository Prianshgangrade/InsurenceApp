"""Audit log reads - ADMIN only, read-only. No update/delete route exists (append-only, 02 §6 / 03 §6)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query

from app.deps import UUID_PATTERN, Repo, require_admin
from app.domain.serialize import audit_out
from app.domain.timeutil import parse_iso
from app.errors import ApiError, validation_error
from app.repo.base import AuditFilter
from app.schemas import DATETIME_PATTERN, AuditEventOut, AuditEventPage, EntityType

router = APIRouter(dependencies=[Depends(require_admin)])  # role check runs before any param validation (02 §0 order)

_UuidQuery = Annotated[str | None, Query(pattern=UUID_PATTERN)]
_DateTimeQuery = Annotated[str | None, Query(pattern=DATETIME_PATTERN)]


def _parse_bound(name: str, value: str | None):
    if value is None:
        return None
    try:
        return parse_iso(value)
    except ValueError:
        raise validation_error(name, "not a valid UTC datetime (YYYY-MM-DDTHH:MM:SS.mmmZ)") from None


@router.get("/audit/events", response_model=AuditEventPage)
async def list_audit_events(
    repo: Repo,
    event_type: Annotated[str | None, Query(min_length=1, max_length=64)] = None,
    entity_type: Annotated[EntityType | None, Query()] = None,
    entity_id: _UuidQuery = None,
    actor_user_id: _UuidQuery = None,
    from_: Annotated[str | None, Query(alias="from", pattern=DATETIME_PATTERN)] = None,
    to: _DateTimeQuery = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict:
    flt = AuditFilter(
        event_type=event_type,
        entity_type=entity_type,
        entity_id=entity_id,
        actor_user_id=actor_user_id,
        created_from=_parse_bound("from", from_),
        created_to=_parse_bound("to", to),
    )
    items, total = await repo.list_audit_events(flt, page, page_size)
    return {"items": [audit_out(d) for d in items], "page": page, "page_size": page_size, "total": total}


@router.get("/audit/events/{event_id}", response_model=AuditEventOut)
async def get_audit_event(event_id: Annotated[str, Path(pattern=UUID_PATTERN)], repo: Repo) -> dict:
    doc = await repo.get_audit_event(event_id)
    if doc is None:
        raise ApiError(404, "NOT_FOUND", "Audit event not found")
    return audit_out(doc)
