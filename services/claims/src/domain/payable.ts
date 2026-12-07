/** Payable amount (04 §3.2). Integer rupees only. */

import { ApiError } from "../errors.js";
import type { PolicySnapshot } from "./types.js";

/** max_payable_inr = max(0, min(claimed_amount_inr, coverage_amount_inr) - deductible_inr) */
export function maxPayableInr(
  claimedAmountInr: number,
  snapshot: Pick<PolicySnapshot, "coverage_amount_inr" | "deductible_inr">,
): number {
  return Math.max(0, Math.min(claimedAmountInr, snapshot.coverage_amount_inr) - snapshot.deductible_inr);
}

/** Valid approval: 1 <= approved_amount_inr <= max_payable_inr. */
export function isValidApprovedAmount(approvedAmountInr: number, maxPayable: number): boolean {
  return Number.isSafeInteger(approvedAmountInr) && approvedAmountInr >= 1 && approvedAmountInr <= maxPayable;
}

/** Throws 422 APPROVED_AMOUNT_EXCEEDS_LIMIT when the approval is outside 1..max_payable (0 included). */
export function assertApprovedAmount(approvedAmountInr: number, maxPayable: number): void {
  if (!isValidApprovedAmount(approvedAmountInr, maxPayable)) {
    const message =
      maxPayable === 0
        ? "Nothing is payable on this claim (max payable is 0); it can only be rejected"
        : `Approved amount must be between 1 and the max payable of ${maxPayable}`;
    throw new ApiError(422, "APPROVED_AMOUNT_EXCEEDS_LIMIT", message);
  }
}
