/** Automatic approval of small claims by the admin copilot (04 §3.4). Pure rules; the route stays thin. */

import { ApiError } from "../errors.js";
import type { ClaimRecord, ProductType } from "./types.js";

/** Inclusive limits on claimed_amount_inr, per product (04 §3.4). */
export const AUTO_APPROVAL_LIMITS_INR: Readonly<Record<ProductType, number>> = {
  AUTO: 5_000,
  HEALTH: 25_000,
  HOME: 50_000,
};

export const AUTO_REVIEW_NOTE = "Reviewed automatically by the admin copilot.";

/** Throws 422 AUTO_APPROVAL_LIMIT_EXCEEDED when the claimed amount is above the product's limit. */
export function assertWithinAutoApprovalLimit(claim: Pick<ClaimRecord, "claimed_amount_inr" | "policy_snapshot">): void {
  const limit = AUTO_APPROVAL_LIMITS_INR[claim.policy_snapshot.product_type];
  if (!(claim.claimed_amount_inr <= limit)) {
    throw new ApiError(
      422,
      "AUTO_APPROVAL_LIMIT_EXCEEDED",
      `The claimed amount is above the ${claim.policy_snapshot.product_type} automatic approval limit of ${limit}`,
    );
  }
}
