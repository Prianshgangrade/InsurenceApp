/** In-memory ClaimsRepository: same semantics as the Mongo one (CAS transitions, newest-first ordering, deep copies
 * so callers can never mutate stored state). Used by the default test run. */

import { CLAIM_STATUSES } from "../domain/types.js";
import type { ClaimRecord, ClaimStats, ClaimStatus, StatusHistoryEntry } from "../domain/types.js";
import type { ClaimFilter, ClaimsRepository, TransitionSet } from "./types.js";

const clone = (r: ClaimRecord): ClaimRecord => structuredClone(r);

export class InMemoryClaimsRepository implements ClaimsRepository {
  private readonly rows = new Map<string, ClaimRecord>();
  up = true;
  bootstrapCalls = 0;

  async ping(): Promise<boolean> {
    return this.up;
  }

  async bootstrap(): Promise<void> {
    if (!this.up) throw new Error("store unavailable");
    this.bootstrapCalls += 1;
  }

  async insert(claim: ClaimRecord): Promise<void> {
    if (this.rows.has(claim.id)) throw new Error(`duplicate _id ${claim.id}`);
    this.rows.set(claim.id, clone(claim));
  }

  async findById(id: string): Promise<ClaimRecord | null> {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }

  async list(filter: ClaimFilter, page: number, pageSize: number): Promise<{ items: ClaimRecord[]; total: number }> {
    const matched = [...this.rows.values()]
      .filter(
        (r) =>
          (filter.owner_user_id === undefined || r.owner_user_id === filter.owner_user_id) &&
          (filter.status === undefined || r.status === filter.status) &&
          (filter.policy_id === undefined || r.policy_id === filter.policy_id),
      )
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const start = (page - 1) * pageSize;
    return { items: matched.slice(start, start + pageSize).map(clone), total: matched.length };
  }

  async stats(): Promise<ClaimStats> {
    const by_status = Object.fromEntries(CLAIM_STATUSES.map((s) => [s, 0])) as Record<ClaimStatus, number>;
    let total_claimed_inr = 0;
    let total_approved_inr = 0;
    let total_paid_inr = 0;
    for (const r of this.rows.values()) {
      by_status[r.status] += 1;
      total_claimed_inr += r.claimed_amount_inr;
      total_approved_inr += r.approved_amount_inr ?? 0;
      if (r.status === "PAID") total_paid_inr += r.approved_amount_inr ?? 0;
    }
    return { total: this.rows.size, by_status, total_claimed_inr, total_approved_inr, total_paid_inr };
  }

  async transition(
    id: string,
    expected: ClaimStatus,
    to: ClaimStatus,
    set: TransitionSet,
    history: StatusHistoryEntry,
    now: Date,
  ): Promise<ClaimRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.status !== expected) return null; // atomic: no await between the check and the write
    const next: ClaimRecord = {
      ...row,
      ...set,
      status: to,
      updated_at: now,
      status_history: [...row.status_history, history],
    };
    this.rows.set(id, clone(next));
    return clone(next);
  }

  async close(): Promise<void> {}
}
