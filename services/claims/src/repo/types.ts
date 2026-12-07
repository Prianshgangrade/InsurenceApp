/** Storage port for the claims collection (03 §4). Implementations: in-memory (tests/dev) and MongoDB. */

import type { ClaimRecord, ClaimStats, ClaimStatus, StatusHistoryEntry } from "../domain/types.js";

export interface ClaimFilter {
  owner_user_id?: string;
  status?: ClaimStatus;
  policy_id?: string;
}

/** Fields a transition may set besides status/updated_at. */
export type TransitionSet = Partial<
  Pick<ClaimRecord, "approved_amount_inr" | "rejection_reason" | "reviewer_user_id" | "payout_id">
>;

export interface ClaimsRepository {
  /** true when the store answers (used by GET /health). */
  ping(): Promise<boolean>;
  /** Idempotent schema bootstrap (indexes). */
  bootstrap(): Promise<void>;
  insert(claim: ClaimRecord): Promise<void>;
  findById(id: string): Promise<ClaimRecord | null>;
  /** Newest first (created_at desc, id desc as tie-break). */
  list(filter: ClaimFilter, page: number, pageSize: number): Promise<{ items: ClaimRecord[]; total: number }>;
  stats(): Promise<ClaimStats>;
  /**
   * Compare-and-set transition: applies only while the stored status equals `expected`
   * (Mongo: findOneAndUpdate({_id, status: expected}, {$set, $push})). Returns the updated record, or null when
   * nothing matched (caller re-reads to decide 404 vs 409).
   */
  transition(
    id: string,
    expected: ClaimStatus,
    to: ClaimStatus,
    set: TransitionSet,
    history: StatusHistoryEntry,
    now: Date,
  ): Promise<ClaimRecord | null>;
  close(): Promise<void>;
}
