"""Event payloads for Notify `POST /internal/events` (02 §6 EventIn, §7 catalog). Pure builders; emission is
best-effort and happens only after the primary change is committed, and only on an actual state change (01 §5).

Status-change events carry data.from_status / data.to_status; actor comes from the request headers, or SYSTEM
(actor_user_id null) for internal-triggered changes such as POLICY_ACTIVATED (02 §7)."""

from typing import Any

from app.domain.serialize import display_number


def _event(
    event_type: str,
    actor_user_id: str | None,
    actor_role: str,
    entity_type: str,
    entity_id: str,
    summary: str,
    data: dict[str, Any],
    recipient_user_id: str | None = None,
    notification: dict[str, str] | None = None,
) -> dict[str, Any]:
    return {
        "event_type": event_type,
        "actor_user_id": actor_user_id,
        "actor_role": actor_role,
        "entity_type": entity_type,
        "entity_id": entity_id,
        "summary": summary,
        "data": data,
        "recipient_user_id": recipient_user_id,
        "notification": notification,
    }


def quote_created(quote: dict[str, Any], actor_id: str, actor_role: str) -> dict[str, Any]:
    return _event(
        "QUOTE_CREATED",
        actor_id,
        actor_role,
        "QUOTE",
        quote["id"],
        f"{quote['product_type']} quote {quote['decision'].lower()} (risk {quote['risk_score']}, {quote['risk_tier']})",
        {
            "from_status": None,
            "to_status": quote["status"],
            "product_type": quote["product_type"],
            "decision": quote["decision"],
            "risk_score": quote["risk_score"],
            "risk_tier": quote["risk_tier"],
            "annual_premium_inr": quote["annual_premium_inr"],
            "assessment_id": quote["assessment_id"],
        },
    )


def policy_created(policy: dict[str, Any], actor_id: str, actor_role: str) -> dict[str, Any]:
    number = display_number("POL", policy["id"])
    return _event(
        "POLICY_CREATED",
        actor_id,
        actor_role,
        "POLICY",
        policy["id"],
        f"Policy {number} created, awaiting payment",
        {
            "from_status": None,
            "to_status": "PENDING_PAYMENT",
            "policy_number": number,
            "quote_id": policy["quote_id"],
            "invoice_id": policy["invoice_id"],
            "product_type": policy["product_type"],
            "annual_premium_inr": policy["annual_premium_inr"],
        },
    )


def policy_activated(policy: dict[str, Any], from_status: str) -> dict[str, Any]:
    number = display_number("POL", policy["id"])
    start, end = policy["start_date"].isoformat(), policy["end_date"].isoformat()
    return _event(
        "POLICY_ACTIVATED",
        None,
        "SYSTEM",
        "POLICY",
        policy["id"],
        f"Policy {number} activated",
        {
            "from_status": from_status,
            "to_status": "ACTIVE",
            "policy_number": number,
            "invoice_id": policy["invoice_id"],
            "start_date": start,
            "end_date": end,
        },
        recipient_user_id=policy["owner_user_id"],
        notification={
            "title": "Policy active",
            "message": f"Your policy {number} is now active from {start} to {end}.",
        },
    )


def policy_cancelled(policy: dict[str, Any], from_status: str, actor_id: str, actor_role: str) -> dict[str, Any]:
    number = display_number("POL", policy["id"])
    return _event(
        "POLICY_CANCELLED",
        actor_id,
        actor_role,
        "POLICY",
        policy["id"],
        f"Policy {number} cancelled",
        {
            "from_status": from_status,
            "to_status": "CANCELLED",
            "policy_number": number,
            "cancel_reason": policy["cancel_reason"],
        },
        recipient_user_id=policy["owner_user_id"],
        notification={"title": "Policy cancelled", "message": f"Your policy {number} has been cancelled."},
    )


def plan_event(event_type: str, plan: dict[str, Any], actor_id: str, actor_role: str) -> dict[str, Any]:
    """PLAN_CREATED / PLAN_UPDATED / PLAN_ARCHIVED / PLAN_RESTORED (02 section 7). No notification; data carries the
    product type only."""
    verb = event_type.removeprefix("PLAN_").lower()
    return _event(
        event_type,
        actor_id,
        actor_role,
        "PLAN",
        plan["id"],
        f"Plan '{plan['name']}' {verb}",
        {"product_type": plan["product_type"]},
    )
