/** Builds the call (K) body from a stored claim (02 §8.1). Pure: the same claim always gives the same request, so the
 * first request (POST /claims) and an admin re-run (POST /claims/{id}/assessment) are identical. */

import { maxPayableInr } from "./payable.js";
import type { AssessmentRequest, ClaimRecord } from "./types.js";

export function assessmentRequest(claim: ClaimRecord): AssessmentRequest {
  return {
    claim_id: claim.id,
    owner_user_id: claim.owner_user_id,
    policy_id: claim.policy_id,
    submission_id: claim.submission_id,
    claim_type: claim.claim_type,
    incident_date: claim.incident_date,
    description: claim.description,
    claimed_amount_inr: claim.claimed_amount_inr,
    max_payable_inr: maxPayableInr(claim.claimed_amount_inr, claim.policy_snapshot),
  };
}
