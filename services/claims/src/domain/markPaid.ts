/** Decision for POST /internal/claims/{id}/mark-paid (02 §4): idempotent on the same payout_id. */

import { ApiError } from "../errors.js";
import { invalidTransition } from "./stateMachine.js";
import type { ClaimRecord } from "./types.js";

export type MarkPaidDecision = "TRANSITION" | "ALREADY_PAID";

/** Check order 409 (state) before 422 (business):
 *  - status not APPROVED/PAID              -> 409 INVALID_STATE_TRANSITION
 *  - payout_id != the claim's payout_id     -> 422 VALIDATION_ERROR (field payout_id)
 *  - PAID with the same payout_id           -> ALREADY_PAID (200, no change, no event)
 *  - APPROVED with the same payout_id       -> TRANSITION */
export function decideMarkPaid(claim: Pick<ClaimRecord, "status" | "payout_id">, payoutId: string): MarkPaidDecision {
  if (claim.status !== "APPROVED" && claim.status !== "PAID") throw invalidTransition(claim.status, "PAID");
  if (claim.payout_id !== payoutId) {
    throw new ApiError(422, "VALIDATION_ERROR", "payout_id does not match the claim's payout", [
      { field: "payout_id", issue: "does not match the claim's payout_id" },
    ]);
  }
  return claim.status === "PAID" ? "ALREADY_PAID" : "TRANSITION";
}
