/** Claims domain + wire types (02 §0.1, §2 Coverage, §4 Claim, §5 Payout, §6 EventIn; 03 §4 document). */

export const CLAIM_STATUSES = ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "PAID"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const CLAIM_TYPES = ["ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export const PRODUCT_TYPES = ["AUTO", "HEALTH", "HOME"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

export type Role = "CLIENT" | "ADMIN";

export interface PolicySnapshot {
  product_type: ProductType;
  coverage_amount_inr: number;
  deductible_inr: number;
}

export interface StatusHistoryEntry {
  status: ClaimStatus;
  changed_at: Date;
  changed_by_user_id: string | null;
  note: string | null;
}

/** Stored shape (03 §4) with `id` in place of Mongo's `_id`; timestamps are real Dates (BSON Date in Mongo). */
export interface ClaimRecord {
  id: string;
  policy_id: string;
  owner_user_id: string;
  status: ClaimStatus;
  claim_type: ClaimType;
  incident_date: string;
  description: string;
  claimed_amount_inr: number;
  approved_amount_inr: number | null;
  rejection_reason: string | null;
  reviewer_user_id: string | null;
  payout_id: string | null;
  /** Rag claim-documents submission (02 §8.1): a plain reference, never validated here. null for older claims. */
  submission_id: string | null;
  policy_snapshot: PolicySnapshot;
  status_history: StatusHistoryEntry[];
  created_at: Date;
  updated_at: Date;
}

/** Wire shape (02 §4 Claim). */
export interface Claim extends Omit<ClaimRecord, "status_history" | "created_at" | "updated_at"> {
  claim_number: string;
  status_history: { status: ClaimStatus; changed_at: string; changed_by_user_id: string | null; note: string | null }[];
  created_at: string;
  updated_at: string;
}

export interface ClaimStats {
  total: number;
  by_status: Record<ClaimStatus, number>;
  total_claimed_inr: number;
  total_approved_inr: number;
  total_paid_inr: number;
}

/** Policy's internal coverage answer (02 §2). */
export interface Coverage {
  policy_id: string;
  owner_user_id: string;
  product_type: ProductType;
  status: "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED" | "EXPIRED";
  covered: boolean;
  reason: null | "POLICY_NOT_ACTIVE" | "INCIDENT_OUTSIDE_COVERAGE_PERIOD";
  coverage_amount_inr: number;
  deductible_inr: number;
  start_date: string | null;
  end_date: string | null;
}

/** Billing payout (02 §5). */
export interface Payout {
  id: string;
  payout_number: string;
  claim_id: string;
  policy_id: string;
  owner_user_id: string;
  amount_inr: number;
  currency: "INR";
  status: "PENDING" | "PAID";
  paid_at: string | null;
  claim_synced: boolean;
  created_at: string;
}

export interface CreatePayoutRequest {
  claim_id: string;
  policy_id: string;
  owner_user_id: string;
  amount_inr: number;
}

/** Call (K) body, Claims -> Rag POST /internal/claim-assessments (02 §8.1 AssessmentRequest). */
export interface AssessmentRequest {
  claim_id: string;
  owner_user_id: string;
  policy_id: string;
  submission_id: string | null;
  claim_type: ClaimType;
  incident_date: string;
  description: string;
  claimed_amount_inr: number;
  /** Formula of 04 §3.2, computed here and never by the model. */
  max_payable_inr: number;
}

/** Rag's 202 answer to call (K). */
export interface AssessmentAccepted {
  claim_id: string;
  state: "RUNNING";
}

/** Notify event (02 §6 EventIn). */
export interface EventIn {
  event_type: string;
  actor_user_id: string | null;
  actor_role: "CLIENT" | "ADMIN" | "SYSTEM" | "ANONYMOUS";
  entity_type: "CLAIM";
  entity_id: string;
  summary: string;
  data: Record<string, unknown>;
  recipient_user_id: string | null;
  notification: { title: string; message: string } | null;
}

/** Who performed an action. SYSTEM = internal-triggered (mark-paid), recorded as changed_by_user_id null. */
export type Actor = { id: string; role: Role } | { id: null; role: "SYSTEM" };
