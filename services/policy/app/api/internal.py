"""Service-to-service routes (never proxied; X-Internal-Key enforced by the middleware; user headers ignored).

- GET  /internal/policies/{id}/coverage?incident_date=YYYY-MM-DD   (call D, from Claims)
- POST /internal/policies/{id}/activate {invoice_id, paid_at}       (call C, from Billing; idempotent)
- GET  /internal/policies/expiring?end_on_or_before=YYYY-MM-DD       (call S, from Agents: renewal reminders)
"""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Path, Query

from app.deps import UUID_PATTERN, Clock, PeersDep, Repo, RequestId, json_body
from app.domain import events
from app.domain.policy_rules import plan_activation
from app.domain.serialize import coverage_out, policy_out
from app.domain.timeutil import parse_date, utc_date
from app.errors import not_found, validation_error
from app.schemas import ActivateIn, parse_body

router = APIRouter()
PolicyId = Annotated[str, Path(pattern=UUID_PATTERN)]


@router.get("/internal/policies/expiring")
def expiring(end_on_or_before: Annotated[str, Query()], repo: Repo, clock: Clock) -> dict[str, Any]:
    try:
        until = parse_date(end_on_or_before)
    except ValueError:
        raise validation_error([{"field": "end_on_or_before", "issue": "must be a valid date YYYY-MM-DD"}]) from None
    with repo.transaction() as tx:
        rows = tx.list_expiring_policies(utc_date(clock()), until, 500)
    return {
        "items": [
            {
                "policy_id": str(r["id"]),
                "owner_user_id": str(r["owner_user_id"]),
                "product_type": r["product_type"],
                "end_date": r["end_date"].isoformat(),
            }
            for r in rows
        ]
    }


@router.get("/internal/policies/{policy_id}/coverage")
def coverage(
    policy_id: PolicyId,
    incident_date: Annotated[str, Query()],
    repo: Repo,
    clock: Clock,
) -> dict[str, Any]:
    try:
        incident = parse_date(incident_date)
    except ValueError:
        raise validation_error([{"field": "incident_date", "issue": "must be a valid date YYYY-MM-DD"}]) from None
    with repo.transaction() as tx:
        row = tx.get_policy(policy_id)
    if row is None:
        raise not_found("Policy")
    return coverage_out(row, incident, utc_date(clock()))


@router.post("/internal/policies/{policy_id}/activate")
def activate(
    policy_id: PolicyId,
    payload: Annotated[Any, Depends(json_body())],
    repo: Repo,
    peers: PeersDep,
    clock: Clock,
    rid: RequestId,
) -> dict[str, Any]:
    body = parse_body(ActivateIn, payload)
    now = clock()
    with repo.transaction() as tx:
        policy = tx.get_policy(policy_id, for_update=True)
        if policy is None:
            raise not_found("Policy")
        plan = plan_activation(policy, body.invoice_id, body.paid_at_utc, now)  # 409 cancelled / 422 mismatch
        updated = tx.update_policy(policy_id, plan.changes) if plan.changes else policy
    if plan.changes:  # events only on an actual state change, never on idempotent replays (01 §5)
        peers.notify.emit(events.policy_activated(updated, policy["status"]), rid)
    return policy_out(updated, utc_date(now))
