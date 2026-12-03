// Claim rules the UI needs: state machine (04 section 3.1), payable amount (3.2) and form validation (02 section 4).
import type { Claim, ClaimStatus, ClaimType, Payout } from "../api/types.ts";
import { formatInr, parseRupees, todayUtc } from "../lib/format.ts";

export const CLAIM_TYPES: ClaimType[] = ["ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"];
export const CLAIM_STATUSES: ClaimStatus[] = ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "PAID"];
/** Happy-path order for the status tracker; REJECTED is the branch off UNDER_REVIEW. */
export const CLAIM_FLOW: ClaimStatus[] = ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "PAID"];

export const DESCRIPTION_MIN = 10;
export const DESCRIPTION_MAX = 2000;
export const REJECT_REASON_MIN = 10;
export const REJECT_REASON_MAX = 500;
export const NOTE_MAX = 500;

export function isTerminal(status: ClaimStatus): boolean {
  return status === "REJECTED" || status === "PAID";
}

/** max_payable = max(0, min(claimed, coverage) - deductible)  (04 section 3.2). */
export function maxPayable(claim: Pick<Claim, "claimed_amount_inr" | "policy_snapshot">): number {
  const { coverage_amount_inr, deductible_inr } = claim.policy_snapshot;
  return Math.max(0, Math.min(claim.claimed_amount_inr, coverage_amount_inr) - deductible_inr);
}

export interface ClaimActions {
  review: boolean;
  approve: boolean;
  reject: boolean;
  /** Disburse (payout) is offered for an APPROVED claim whose payout has not been fully synced yet. */
  disburse: boolean;
}

/** Which admin buttons are valid from the claim's current status (anything else would be a 409). */
export function availableActions(claim: Pick<Claim, "status">, payout?: Pick<Payout, "status" | "claim_synced"> | null): ClaimActions {
  return {
    review: claim.status === "SUBMITTED",
    approve: claim.status === "UNDER_REVIEW",
    reject: claim.status === "UNDER_REVIEW",
    disburse: claim.status === "APPROVED" && payout != null && !(payout.status === "PAID" && payout.claim_synced),
  };
}

export function validateApprovedAmount(text: string, max: number): string | null {
  if (max <= 0) return "Nothing is payable on this claim (deductible covers it). It can only be rejected.";
  const n = parseRupees(text);
  if (n === null || n < 1) return "Enter a whole-rupee amount of at least ₹1.";
  if (n > max) return `Approved amount can be at most ${formatInr(max)} for this claim.`;
  return null;
}

export function validateRejectReason(reason: string): string | null {
  const len = reason.trim().length;
  if (len < REJECT_REASON_MIN) return `Give a reason of at least ${REJECT_REASON_MIN} characters.`;
  if (len > REJECT_REASON_MAX) return `Reason can be at most ${REJECT_REASON_MAX} characters.`;
  return null;
}

export interface ClaimFormValues {
  policy_id: string;
  claim_type: ClaimType | "";
  incident_date: string;
  description: string;
  claimed_amount_inr: string;
}

export function validateClaimForm(values: ClaimFormValues, now: Date = new Date()): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!values.policy_id) errors.policy_id = "Choose the policy this claim is for.";
  if (!values.claim_type) errors.claim_type = "Choose a claim type.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.incident_date) || Number.isNaN(Date.parse(values.incident_date))) {
    errors.incident_date = "Enter the date of the incident.";
  } else if (values.incident_date > todayUtc(now)) {
    errors.incident_date = "The incident date cannot be in the future.";
  }
  const len = values.description.trim().length;
  if (len < DESCRIPTION_MIN || len > DESCRIPTION_MAX) {
    errors.description = `Describe what happened in ${DESCRIPTION_MIN} to ${DESCRIPTION_MAX} characters.`;
  }
  const amount = parseRupees(values.claimed_amount_inr);
  if (amount === null || amount < 1) errors.claimed_amount_inr = "Enter a whole-rupee amount of at least ₹1.";
  return errors;
}
