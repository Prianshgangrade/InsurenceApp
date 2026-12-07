/** Claim events for Notify (02 §7): every claim event notifies the claim owner; status changes carry
 * data.from_status / data.to_status; actor from the request headers (SYSTEM with null id for mark-paid). */

import { claimNumber } from "./serialize.js";
import type { Actor, ClaimRecord, ClaimStatus, EventIn } from "./types.js";

export const EVENT_TYPES: Record<ClaimStatus, string> = {
  SUBMITTED: "CLAIM_SUBMITTED",
  UNDER_REVIEW: "CLAIM_UNDER_REVIEW",
  APPROVED: "CLAIM_APPROVED",
  REJECTED: "CLAIM_REJECTED",
  PAID: "CLAIM_PAID",
};

const TITLES: Record<ClaimStatus, string> = {
  SUBMITTED: "Claim received",
  UNDER_REVIEW: "Claim under review",
  APPROVED: "Claim approved",
  REJECTED: "Claim rejected",
  PAID: "Claim paid",
};

function message(to: ClaimStatus, number: string, claim: ClaimRecord): string {
  switch (to) {
    case "SUBMITTED":
      return `We have received your claim ${number}.`;
    case "UNDER_REVIEW":
      return `Your claim ${number} is now under review.`;
    case "APPROVED":
      return `Your claim ${number} was approved for INR ${claim.approved_amount_inr ?? 0}.`;
    case "REJECTED":
      return `Your claim ${number} was rejected.`;
    case "PAID":
      return `The payout for your claim ${number} has been paid.`;
  }
}

/** Builds the EventIn for a claim that just reached `to` (from `from`; null on creation). */
export function claimEvent(
  claim: ClaimRecord,
  from: ClaimStatus | null,
  to: ClaimStatus,
  actor: Actor,
  extra: Record<string, unknown> = {},
): EventIn {
  const number = claimNumber(claim.id);
  return {
    event_type: EVENT_TYPES[to],
    actor_user_id: actor.id,
    actor_role: actor.role,
    entity_type: "CLAIM",
    entity_id: claim.id,
    summary: from === null ? `Claim ${number} submitted` : `Claim ${number} ${from} -> ${to}`,
    data: { from_status: from, to_status: to, claim_number: number, policy_id: claim.policy_id, ...extra },
    recipient_user_id: claim.owner_user_id,
    notification: { title: TITLES[to], message: message(to, number, claim) },
  };
}
