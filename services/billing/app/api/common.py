"""Shared route plumbing: the use-case context and pagination/ID query types."""

from typing import Annotated

from fastapi import Depends, Path, Query, Request

from app.deps import UUID_PATTERN
from app.service import Ctx


def get_ctx(request: Request) -> Ctx:
    state = request.app.state
    return Ctx(repo=state.repo, peers=state.peers, clock=state.clock, request_id=request.state.request_id)


CtxDep = Annotated[Ctx, Depends(get_ctx)]
IdPath = Annotated[str, Path(pattern=UUID_PATTERN)]
UuidQuery = Annotated[str | None, Query(pattern=UUID_PATTERN)]
PageQuery = Annotated[int, Query(ge=1)]
PageSizeQuery = Annotated[int, Query(ge=1, le=100)]
