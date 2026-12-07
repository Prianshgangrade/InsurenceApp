/** Coverage decision for POST /claims (02 §4), first failure wins:
 *  404 (Policy 404, or owner_user_id != caller) -> 422 covered=false (reason as code) -> 422 CLAIM_EXCEEDS_COVERAGE.
 *  Returns the policy snapshot to store on success. */

import { ApiError, notFound, upstreamUnavailable } from "../errors.js";
import type { Coverage, PolicySnapshot } from "./types.js";

const REASON_MESSAGES: Record<NonNullable<Coverage["reason"]>, string> = {
  POLICY_NOT_ACTIVE: "Claims can only be filed against an active policy",
  INCIDENT_OUTSIDE_COVERAGE_PERIOD: "The incident date is outside the policy's coverage period",
};

/** `coverage` null = Policy answered 404. Throws the ApiError the endpoint must return; else the snapshot. */
export function evaluateCoverage(coverage: Coverage | null, userId: string, claimedAmountInr: number): PolicySnapshot {
  if (coverage === null || coverage.owner_user_id !== userId) throw notFound("Policy not found");
  if (!coverage.covered) {
    if (coverage.reason === null) throw upstreamUnavailable("Policy service returned covered=false without a reason");
    throw new ApiError(422, coverage.reason, REASON_MESSAGES[coverage.reason]);
  }
  if (claimedAmountInr > coverage.coverage_amount_inr) {
    throw new ApiError(
      422,
      "CLAIM_EXCEEDS_COVERAGE",
      `Claimed amount exceeds the policy coverage of ${coverage.coverage_amount_inr}`,
    );
  }
  return {
    product_type: coverage.product_type,
    coverage_amount_inr: coverage.coverage_amount_inr,
    deductible_inr: coverage.deductible_inr,
  };
}
