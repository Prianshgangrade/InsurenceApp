"""Updates (04 §10.5, §10.6): which changes become updates, their fixed texts, reminder windows and the email. Pure."""

from dataclasses import dataclass
from datetime import date
from email.message import EmailMessage
from email.utils import format_datetime
from typing import Any

from app.domain.facts import display_number, inr

FEED_KINDS = (
    "POLICY_ACTIVATED",
    "POLICY_CANCELLED",
    "PAYMENT_FAILED",
    "CLAIM_SUBMITTED",
    "CLAIM_UNDER_REVIEW",
    "CLAIM_APPROVED",
    "CLAIM_REJECTED",
    "CLAIM_PAID",
)
INVOICE_DAYS = 3
POLICY_DAYS_30 = 30
POLICY_DAYS_7 = 7
FROM_ADDRESS = "updates@insure.local"

# kind -> (title, message, next_step)
TEMPLATES: dict[str, tuple[str, str, str | None]] = {
    "POLICY_ACTIVATED": (
        "Your policy is active",
        "Policy {number} is now active. Your cover has started.",
        "See the details under Policies.",
    ),
    "POLICY_CANCELLED": (
        "Your policy was cancelled",
        "Policy {number} has been cancelled.",
        "If you did not expect this, please contact support.",
    ),
    "PAYMENT_FAILED": (
        "Your payment did not go through",
        "A premium payment was declined, so the policy is not active yet.",
        "Pay the open invoice under Billing with another card.",
    ),
    "CLAIM_SUBMITTED": (
        "We received your claim",
        "Claim {number} has been filed.",
        "We will tell you when an officer starts the review.",
    ),
    "CLAIM_UNDER_REVIEW": (
        "Your claim is being reviewed",
        "An officer is now reviewing claim {number}.",
        "Nothing to do for now; we will tell you the decision.",
    ),
    "CLAIM_APPROVED": (
        "Your claim was approved",
        "Claim {number} has been approved and the payout is being prepared.",
        "We will tell you when the money is sent.",
    ),
    "CLAIM_REJECTED": (
        "Decision on your claim",
        "Claim {number} was not approved.",
        "Open the claim to read the reason, or ask the assistant.",
    ),
    "CLAIM_PAID": ("Your claim has been paid", "The payout for claim {number} has been sent.", None),
    "INVOICE_DUE_SOON": (
        "Premium due soon",
        "Invoice {number} for {amount} is due on {date}.",
        "Pay it under Billing.",
    ),
    "POLICY_EXPIRING_30": (
        "Your policy ends soon",
        "Policy {number} ends on {date}.",
        "Get a new quote under Quotes to stay covered.",
    ),
    "POLICY_EXPIRING_7": (
        "Your policy ends in a few days",
        "Policy {number} ends on {date}.",
        "Get a new quote under Quotes to stay covered.",
    ),
}
_PREFIX = {"POLICY": "POL", "CLAIM": "CLM", "INVOICE": "INV"}  # a PAYMENT has no display number


@dataclass(frozen=True)
class Candidate:
    """A change that may become an update (skipped when `dedup_key` already exists)."""

    user_id: str
    kind: str
    entity_type: str
    entity_id: str | None
    dedup_key: str
    amount_inr: int | None = None
    date: str | None = None

    @property
    def number(self) -> str | None:
        prefix = _PREFIX.get(self.entity_type)
        return display_number(prefix, self.entity_id) if prefix and self.entity_id else None


def from_feed(item: dict[str, Any]) -> Candidate | None:
    """A Notify feed item -> a candidate, or None when its event type is not an update kind."""
    if item.get("event_type") not in FEED_KINDS:
        return None
    return Candidate(
        user_id=item["user_id"],
        kind=item["event_type"],
        entity_type=item["entity_type"],
        entity_id=item.get("entity_id"),
        dedup_key=f"n:{item['id']}",
    )


def invoice_reminder(item: dict[str, Any]) -> Candidate:
    return Candidate(
        user_id=item["owner_user_id"],
        kind="INVOICE_DUE_SOON",
        entity_type="INVOICE",
        entity_id=item["invoice_id"],
        dedup_key=f"INVOICE_DUE_SOON:{item['invoice_id']}",
        amount_inr=item["amount_inr"],
        date=item["due_date"],
    )


def policy_reminder(item: dict[str, Any], today: date) -> Candidate | None:
    """7 < days left <= 30 -> the 30-day reminder; <= 7 -> the 7-day one only."""
    days_left = (date.fromisoformat(item["end_date"]) - today).days
    if days_left < 0 or days_left > POLICY_DAYS_30:
        return None
    kind = "POLICY_EXPIRING_7" if days_left <= POLICY_DAYS_7 else "POLICY_EXPIRING_30"
    return Candidate(
        user_id=item["owner_user_id"],
        kind=kind,
        entity_type="POLICY",
        entity_id=item["policy_id"],
        dedup_key=f"{kind}:{item['policy_id']}",
        date=item["end_date"],
    )


def texts(c: Candidate) -> tuple[str, str, str | None]:
    title, message, next_step = TEMPLATES[c.kind]
    values = {
        "number": c.number or "",
        "amount": inr(c.amount_inr) if c.amount_inr is not None else "",
        "date": c.date or "",
    }
    return title, message.format(**values), next_step


def template_summary(message: str, next_step: str | None) -> str:
    return message if next_step is None else f"{message}\n\n{next_step}"


def recipient_address(user_id: str) -> str:
    return f"user-{user_id}@example.invalid"


def email_body(summary: str) -> str:
    return f"Hello,\n\n{summary}\n\nYour insurance team\n\n(Simulated email: it was not sent.)\n"


def eml(outbox_id: str, user_id: str, subject: str, body: str, created: Any) -> bytes:
    """RFC 5322 text of a simulated email (04 §10.6)."""
    msg = EmailMessage()
    msg["From"] = FROM_ADDRESS
    msg["To"] = recipient_address(user_id)
    msg["Subject"] = subject
    msg["Date"] = format_datetime(created)
    msg["Message-ID"] = f"<{outbox_id}@insure.local>"
    msg.set_content(body)
    return msg.as_bytes()
