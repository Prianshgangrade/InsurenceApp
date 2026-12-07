/** Record -> wire Claim (02 §4). Display number CLM- + first 8 hex of the id, uppercase; computed, never stored. */

import { toIso } from "./time.js";
import type { Claim, ClaimRecord } from "./types.js";

export function claimNumber(id: string): string {
  return `CLM-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

export function toClaim(r: ClaimRecord): Claim {
  return {
    id: r.id,
    claim_number: claimNumber(r.id),
    policy_id: r.policy_id,
    owner_user_id: r.owner_user_id,
    status: r.status,
    claim_type: r.claim_type,
    incident_date: r.incident_date,
    description: r.description,
    claimed_amount_inr: r.claimed_amount_inr,
    approved_amount_inr: r.approved_amount_inr,
    rejection_reason: r.rejection_reason,
    reviewer_user_id: r.reviewer_user_id,
    payout_id: r.payout_id,
    submission_id: r.submission_id ?? null,
    policy_snapshot: {
      product_type: r.policy_snapshot.product_type,
      coverage_amount_inr: r.policy_snapshot.coverage_amount_inr,
      deductible_inr: r.policy_snapshot.deductible_inr,
    },
    status_history: r.status_history.map((h) => ({
      status: h.status,
      changed_at: toIso(h.changed_at),
      changed_by_user_id: h.changed_by_user_id,
      note: h.note,
    })),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}
