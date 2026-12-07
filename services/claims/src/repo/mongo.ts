/** MongoDB ClaimsRepository. Owns database `claims_db`, collection `claims` (03 §4). `_id` holds the claim UUID
 * string (exposed as `id`). Transitions are compare-and-set findOneAndUpdate({_id, status: expected}). */

import { MongoClient } from "mongodb";
import type { Collection, Db, IndexSpecification, CreateIndexesOptions } from "mongodb";
import { CLAIM_STATUSES } from "../domain/types.js";
import type { ClaimRecord, ClaimStats, ClaimStatus, StatusHistoryEntry } from "../domain/types.js";
import type { ClaimFilter, ClaimsRepository, TransitionSet } from "./types.js";

export const COLLECTION = "claims";
export const DEFAULT_DB = "claims_db";

/** Exactly the indexes of 03 §4. Explicit names make createIndex idempotent across restarts. */
export const INDEXES: readonly { key: IndexSpecification; options: CreateIndexesOptions & { name: string } }[] = [
  { key: { owner_user_id: 1, created_at: -1 }, options: { name: "owner_user_id_1_created_at_-1" } },
  { key: { status: 1, created_at: -1 }, options: { name: "status_1_created_at_-1" } },
  { key: { policy_id: 1 }, options: { name: "policy_id_1" } },
  { key: { payout_id: 1 }, options: { name: "payout_id_1", sparse: true } },
];

export type ClaimDoc = Omit<ClaimRecord, "id"> & { _id: string };

export function toDoc(r: ClaimRecord): ClaimDoc {
  const { id, ...rest } = r;
  return { _id: id, ...rest };
}

export function fromDoc(d: ClaimDoc): ClaimRecord {
  const { _id, ...rest } = d;
  return {
    id: _id,
    policy_id: rest.policy_id,
    owner_user_id: rest.owner_user_id,
    status: rest.status,
    claim_type: rest.claim_type,
    incident_date: rest.incident_date,
    description: rest.description,
    claimed_amount_inr: rest.claimed_amount_inr,
    approved_amount_inr: rest.approved_amount_inr ?? null,
    rejection_reason: rest.rejection_reason ?? null,
    reviewer_user_id: rest.reviewer_user_id ?? null,
    payout_id: rest.payout_id ?? null,
    submission_id: rest.submission_id ?? null, // older documents have no such field
    policy_snapshot: {
      product_type: rest.policy_snapshot.product_type,
      coverage_amount_inr: rest.policy_snapshot.coverage_amount_inr,
      deductible_inr: rest.policy_snapshot.deductible_inr,
    },
    status_history: rest.status_history.map((h) => ({
      status: h.status,
      changed_at: h.changed_at,
      changed_by_user_id: h.changed_by_user_id ?? null,
      note: h.note ?? null,
    })),
    created_at: rest.created_at,
    updated_at: rest.updated_at,
  };
}

const NEWEST_FIRST = { created_at: -1, _id: -1 } as const;

export class MongoClaimsRepository implements ClaimsRepository {
  private readonly claims: Collection<ClaimDoc>;

  constructor(
    private readonly db: Db,
    private readonly client?: MongoClient,
  ) {
    this.claims = db.collection<ClaimDoc>(COLLECTION);
  }

  /** 1 s server-selection/connect timeouts keep /health answering DOWN well inside the gateway's 2 s budget (01 §4). */
  static fromUrl(url: string): MongoClaimsRepository {
    const client = new MongoClient(url, {
      serverSelectionTimeoutMS: 1000,
      connectTimeoutMS: 1000,
      appName: "claims-service",
    });
    return new MongoClaimsRepository(client.db(dbNameFromUrl(url)), client);
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  async bootstrap(): Promise<void> {
    for (const { key, options } of INDEXES) await this.claims.createIndex(key, options);
  }

  async insert(claim: ClaimRecord): Promise<void> {
    await this.claims.insertOne(toDoc(claim));
  }

  async findById(id: string): Promise<ClaimRecord | null> {
    const doc = await this.claims.findOne({ _id: id });
    return doc ? fromDoc(doc) : null;
  }

  async list(filter: ClaimFilter, page: number, pageSize: number): Promise<{ items: ClaimRecord[]; total: number }> {
    const query: Partial<Pick<ClaimDoc, "owner_user_id" | "status" | "policy_id">> = {};
    if (filter.owner_user_id !== undefined) query.owner_user_id = filter.owner_user_id;
    if (filter.status !== undefined) query.status = filter.status;
    if (filter.policy_id !== undefined) query.policy_id = filter.policy_id;
    const [docs, total] = await Promise.all([
      this.claims
        .find(query)
        .sort(NEWEST_FIRST)
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
      this.claims.countDocuments(query),
    ]);
    return { items: docs.map((d) => fromDoc(d as ClaimDoc)), total };
  }

  async stats(): Promise<ClaimStats> {
    const rows = await this.claims
      .aggregate<{ _id: ClaimStatus; count: number; claimed: number; approved: number }>([
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            claimed: { $sum: "$claimed_amount_inr" },
            approved: { $sum: { $ifNull: ["$approved_amount_inr", 0] } },
          },
        },
      ])
      .toArray();
    const by_status = Object.fromEntries(CLAIM_STATUSES.map((s) => [s, 0])) as Record<ClaimStatus, number>;
    const stats: ClaimStats = { total: 0, by_status, total_claimed_inr: 0, total_approved_inr: 0, total_paid_inr: 0 };
    for (const row of rows) {
      if (!(row._id in by_status)) continue;
      by_status[row._id] = row.count;
      stats.total += row.count;
      stats.total_claimed_inr += row.claimed;
      stats.total_approved_inr += row.approved;
      if (row._id === "PAID") stats.total_paid_inr += row.approved;
    }
    return stats;
  }

  async transition(
    id: string,
    expected: ClaimStatus,
    to: ClaimStatus,
    set: TransitionSet,
    history: StatusHistoryEntry,
    now: Date,
  ): Promise<ClaimRecord | null> {
    const doc = await this.claims.findOneAndUpdate(
      { _id: id, status: expected },
      { $set: { ...set, status: to, updated_at: now }, $push: { status_history: history } },
      { returnDocument: "after" },
    );
    return doc ? fromDoc(doc) : null;
  }

  async close(): Promise<void> {
    await this.client?.close();
  }
}

/** Database named in the URL path (…/claims_db?…), else claims_db. */
export function dbNameFromUrl(url: string): string {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(url);
  return match?.[1] ? decodeURIComponent(match[1]) : DEFAULT_DB;
}
