"""Event payloads Billing emits to Notify (02 §7): EventIn bodies, built purely from committed rows.

Rules: emit only on an actual state change (never on idempotent replays); status-change events carry
data.from_status / data.to_status; actor comes from the request headers, or SYSTEM for internal-triggered changes;
`data` never contains secrets (no payment token, not even its last 4 chars).
"""

from typing import Any

from app.domain.serialize import display_number


def _event(
    event_type: str,
    *,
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
        "summary": summary[:300],
        "data": data,
        "recipient_user_id": recipient_user_id,
        "notification": notification,
    }


def invoice_created(invoice: dict[str, Any]) -> dict[str, Any]:
    number = display_number("INV", invoice["id"])
    return _event(
        "INVOICE_CREATED",
        actor_user_id=None,
        actor_role="SYSTEM",
        entity_type="INVOICE",
        entity_id=invoice["id"],
        summary=f"Invoice {number} created for policy {display_number('POL', invoice['policy_id'])}",
        data={
            "invoice_number": number,
            "policy_id": invoice["policy_id"],
            "owner_user_id": invoice["owner_user_id"],
            "amount_inr": invoice["amount_inr"],
            "from_status": None,
            "to_status": "OPEN",
        },
    )


def payment_succeeded(invoice: dict[str, Any], payment: dict[str, Any], actor_id: str, actor_role: str):
    number = display_number("INV", invoice["id"])
    return _event(
        "PAYMENT_SUCCEEDED",
        actor_user_id=actor_id,
        actor_role=actor_role,
        entity_type="PAYMENT",
        entity_id=payment["id"],
        summary=f"Payment for {number} succeeded",
        data={
            "invoice_id": invoice["id"],
            "invoice_number": number,
            "policy_id": invoice["policy_id"],
            "amount_inr": payment["amount_inr"],
            "from_status": "OPEN",  # invoice status transition caused by this payment
            "to_status": "PAID",
        },
    )


def payment_failed(invoice: dict[str, Any], payment: dict[str, Any], actor_id: str, actor_role: str):
    number = display_number("INV", invoice["id"])
    return _event(
        "PAYMENT_FAILED",
        actor_user_id=actor_id,
        actor_role=actor_role,
        entity_type="PAYMENT",
        entity_id=payment["id"],
        summary=f"Payment for {number} was declined",
        data={
            "invoice_id": invoice["id"],
            "invoice_number": number,
            "policy_id": invoice["policy_id"],
            "amount_inr": payment["amount_inr"],
            "failure_code": payment["failure_code"],
        },
        recipient_user_id=invoice["owner_user_id"],
        notification={
            "title": "Payment declined",
            "message": f"Your payment for invoice {number} was declined. Please try a different card.",
        },
    )


def payout_created(payout: dict[str, Any]) -> dict[str, Any]:
    number = display_number("PAY", payout["id"])
    return _event(
        "PAYOUT_CREATED",
        actor_user_id=None,
        actor_role="SYSTEM",
        entity_type="PAYOUT",
        entity_id=payout["id"],
        summary=f"Payout {number} created for claim {display_number('CLM', payout['claim_id'])}",
        data={
            "payout_number": number,
            "claim_id": payout["claim_id"],
            "policy_id": payout["policy_id"],
            "owner_user_id": payout["owner_user_id"],
            "amount_inr": payout["amount_inr"],
            "from_status": None,
            "to_status": "PENDING",
        },
    )


def payout_disbursed(payout: dict[str, Any], actor_id: str, actor_role: str) -> dict[str, Any]:
    number = display_number("PAY", payout["id"])
    return _event(
        "PAYOUT_DISBURSED",
        actor_user_id=actor_id,
        actor_role=actor_role,
        entity_type="PAYOUT",
        entity_id=payout["id"],
        summary=f"Payout {number} disbursed",
        data={
            "payout_number": number,
            "claim_id": payout["claim_id"],
            "policy_id": payout["policy_id"],
            "amount_inr": payout["amount_inr"],
            "from_status": "PENDING",
            "to_status": "PAID",
        },
    )
