/** Claim state machine (04 §3.1). Any transition not drawn -> 409 INVALID_STATE_TRANSITION. */

import { ApiError } from "../errors.js";
import type { ClaimStatus } from "./types.js";

/** The only edges that exist. REJECTED and PAID are terminal. Creation (– -> SUBMITTED) is not a transition. */
export const TRANSITIONS: Readonly<Record<ClaimStatus, readonly ClaimStatus[]>> = {
  SUBMITTED: ["UNDER_REVIEW"],
  UNDER_REVIEW: ["APPROVED", "REJECTED"],
  APPROVED: ["PAID"],
  REJECTED: [],
  PAID: [],
};

export function isTerminal(status: ClaimStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export function canTransition(from: ClaimStatus, to: ClaimStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function invalidTransition(from: ClaimStatus, to: ClaimStatus): ApiError {
  return new ApiError(409, "INVALID_STATE_TRANSITION", `A claim in status ${from} cannot move to ${to}`);
}

/** Throws 409 INVALID_STATE_TRANSITION unless `from -> to` is an edge of 04 §3.1. */
export function assertTransition(from: ClaimStatus, to: ClaimStatus): void {
  if (!canTransition(from, to)) throw invalidTransition(from, to);
}
