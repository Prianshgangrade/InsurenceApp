/** Test harness. Every API test runs against each storage backend:
 *   memory - src/repo/memory.ts (default, no dependencies)
 *   live   - the real MongoClaimsRepository on a real MongoDB; only when CLAIMS_TEST_MONGO_URL is set. The `claims`
 *            collection of that database is wiped before every test (vitest runs files serially in this mode). */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { MongoClient } from "mongodb";
import request from "supertest";
import type { Test } from "supertest";
import { createApp } from "../../src/app.js";
import type { ClaimsApp } from "../../src/app.js";
import type { Deps } from "../../src/deps.js";
import { silentLogger } from "../../src/logger.js";
import { InMemoryClaimsRepository } from "../../src/repo/memory.js";
import { COLLECTION, MongoClaimsRepository, dbNameFromUrl } from "../../src/repo/mongo.js";
import type { ClaimsRepository } from "../../src/repo/types.js";
import { FakeBilling, FakeNotify, FakePolicy, FakeRag } from "./fakes.js";
import type { FakePolicyRecord } from "./fakes.js";

export const LIVE_URL = process.env.CLAIMS_TEST_MONGO_URL;
export type Backend = "memory" | "live";
export const BACKENDS: Backend[] = ["memory", ...(LIVE_URL ? (["live"] as const) : [])];

export const INTERNAL_KEY = "test-internal-key";
export const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
export const ALICE_ID = "00000000-0000-4000-8000-0000000000a1";
export const BOB_ID = "00000000-0000-4000-8000-0000000000a2";
export const CAROL_ID = "00000000-0000-4000-8000-0000000000a3";

export type Who = "admin" | "alice" | "bob" | "carol" | "internal" | "none";
const IDS: Record<Exclude<Who, "internal" | "none">, [string, string]> = {
  admin: [ADMIN_ID, "ADMIN"],
  alice: [ALICE_ID, "CLIENT"],
  bob: [BOB_ID, "CLIENT"],
  carol: [CAROL_ID, "CLIENT"],
};

/** Headers the gateway would inject (or only the internal key for service-to-service calls). */
export function headers(who: Who): Record<string, string> {
  if (who === "none") return {};
  if (who === "internal") return { "X-Internal-Key": INTERNAL_KEY };
  const [id, role] = IDS[who];
  return { "X-Internal-Key": INTERNAL_KEY, "X-User-Id": id, "X-User-Role": role };
}

/** Deterministic clock: each call returns a time `stepMs` later, starting 2026-12-01T10:00:00.123Z. */
export class SteppingClock {
  now: Date;
  constructor(
    start = new Date("2026-12-01T10:00:00.123Z"),
    private readonly stepMs = 1000,
  ) {
    this.now = start;
  }
  readonly tick = (): Date => {
    const current = this.now;
    this.now = new Date(current.getTime() + this.stepMs);
    return current;
  };
}

export interface Ctx {
  backend: Backend;
  app: ClaimsApp;
  repo: ClaimsRepository;
  memory?: InMemoryClaimsRepository;
  policy: FakePolicy;
  billing: FakeBilling;
  notify: FakeNotify;
  rag: FakeRag;
  clock: SteppingClock;
  deps: Deps;
  /** Raw Mongo handle (live only). */
  mongo?: MongoClient;
  /** Alice's ACTIVE AUTO policy: coverage 500_000, deductible 10_000, term 2026-11-01..2027-10-31. */
  alicePolicy: FakePolicyRecord;
  call(method: "get" | "post", path: string, who: Who, body?: unknown): Test;
}

export function makeDeps(repo: ClaimsRepository, overrides: Partial<Deps> = {}) {
  const policy = new FakePolicy();
  const billing = new FakeBilling();
  const notify = new FakeNotify();
  const rag = new FakeRag();
  const clock = new SteppingClock();
  const deps: Deps = {
    repo,
    policy,
    billing,
    notify,
    rag,
    internalKey: INTERNAL_KEY,
    log: silentLogger,
    clock: clock.tick,
    newId: randomUUID,
    healthTimeoutMs: 500,
    ...overrides,
  };
  return { deps, policy, billing, notify, rag, clock };
}

export function activePolicy(owner = ALICE_ID, over: Partial<FakePolicyRecord> = {}): FakePolicyRecord {
  return {
    id: randomUUID(),
    owner_user_id: owner,
    product_type: "AUTO",
    status: "ACTIVE",
    coverage_amount_inr: 500_000,
    deductible_inr: 10_000,
    start_date: "2026-11-01",
    end_date: "2027-10-31",
    ...over,
  };
}

/**
 * Registers per-test setup for `backend` inside the current describe block and returns a getter for the fresh
 * context. Live: one MongoClient per file, indexes bootstrapped once, `claims` wiped before each test.
 */
export function useBackend(backend: Backend): () => Ctx {
  let ctx: Ctx | undefined;
  let mongo: MongoClient | undefined;

  if (backend === "live") {
    beforeAll(async () => {
      mongo = new MongoClient(LIVE_URL as string, { serverSelectionTimeoutMS: 3000 });
      await mongo.connect();
    });
    afterAll(async () => {
      await mongo?.close();
    });
  }

  beforeEach(async () => {
    let repo: ClaimsRepository;
    let memory: InMemoryClaimsRepository | undefined;
    if (backend === "live") {
      const db = (mongo as MongoClient).db(dbNameFromUrl(LIVE_URL as string));
      await db.collection(COLLECTION).deleteMany({});
      repo = new MongoClaimsRepository(db); // no client: the shared one is closed in afterAll
      await repo.bootstrap();
    } else {
      memory = new InMemoryClaimsRepository();
      repo = memory;
    }
    const { deps, policy, billing, notify, rag, clock } = makeDeps(repo);
    const app = createApp(deps, { bootstrapped: true });
    const alicePolicy = policy.add(activePolicy());
    ctx = {
      backend,
      app,
      repo,
      memory,
      policy,
      billing,
      notify,
      rag,
      clock,
      deps,
      mongo,
      alicePolicy,
      call(method, path, who, body) {
        const req = request(app)[method](path).set(headers(who));
        return body === undefined ? req : req.send(body as object);
      },
    };
  });

  return () => {
    if (!ctx) throw new Error("context not initialised");
    return ctx;
  };
}

export function claimBody(policyId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    policy_id: policyId,
    claim_type: "ACCIDENT",
    incident_date: "2026-11-15",
    description: "Rear-ended at a junction; bumper and boot damaged.",
    claimed_amount_inr: 150_000,
    ...over,
  };
}

/** Submits a claim as alice on her active policy (claimed 150_000 -> max payable 140_000). */
export async function submitClaim(c: Ctx, over: Record<string, unknown> = {}, who: Who = "alice") {
  const res = await c.call("post", "/claims", who, claimBody(c.alicePolicy.id, over));
  if (res.status !== 201) throw new Error(`submit failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; [k: string]: unknown };
}

export async function reviewedClaim(c: Ctx, over: Record<string, unknown> = {}) {
  const claim = await submitClaim(c, over);
  const res = await c.call("post", `/claims/${claim.id}/review`, "admin", {});
  if (res.status !== 200) throw new Error(`review failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; [k: string]: unknown };
}

export async function approvedClaim(c: Ctx, amount = 140_000) {
  const claim = await reviewedClaim(c);
  const res = await c.call("post", `/claims/${claim.id}/approve`, "admin", { approved_amount_inr: amount });
  if (res.status !== 200) throw new Error(`approve failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; payout_id: string; [k: string]: unknown };
}

export async function rejectedClaim(c: Ctx) {
  const claim = await reviewedClaim(c);
  const res = await c.call("post", `/claims/${claim.id}/reject`, "admin", { reason: "Policy exclusion applies to this loss." });
  if (res.status !== 200) throw new Error(`reject failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; [k: string]: unknown };
}

export async function paidClaim(c: Ctx) {
  const claim = await approvedClaim(c);
  const res = await c
    .call("post", `/internal/claims/${claim.id}/mark-paid`, "internal", { payout_id: claim.payout_id, paid_at: "2026-12-01T12:00:00.000Z" });
  if (res.status !== 200) throw new Error(`mark-paid failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; payout_id: string; [k: string]: unknown };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Asserts the exact 02 §4 Claim key set and the cross-cutting format rules. Returns a list of problems. */
export function claimShapeProblems(c: Record<string, unknown>): string[] {
  const keys = [
    "id", "claim_number", "policy_id", "owner_user_id", "status", "claim_type", "incident_date", "description",
    "claimed_amount_inr", "approved_amount_inr", "rejection_reason", "reviewer_user_id", "payout_id", "submission_id",
    "policy_snapshot", "status_history", "created_at", "updated_at",
  ].sort();
  const out: string[] = [];
  const actual = Object.keys(c).sort();
  if (JSON.stringify(actual) !== JSON.stringify(keys)) out.push(`keys ${actual.join(",")}`);
  if (!UUID_RE.test(String(c.id))) out.push("id not uuid");
  if (c.claim_number !== `CLM-${String(c.id).replace(/-/g, "").slice(0, 8).toUpperCase()}`) out.push("claim_number");
  if (!ISO_MS_Z.test(String(c.created_at)) || !ISO_MS_Z.test(String(c.updated_at))) out.push("timestamps");
  for (const h of c.status_history as Record<string, unknown>[]) {
    if (JSON.stringify(Object.keys(h).sort()) !== JSON.stringify(["changed_at", "changed_by_user_id", "note", "status"])) out.push("history keys");
    if (!ISO_MS_Z.test(String(h.changed_at))) out.push("history changed_at");
  }
  const snap = c.policy_snapshot as Record<string, unknown>;
  if (JSON.stringify(Object.keys(snap).sort()) !== JSON.stringify(["coverage_amount_inr", "deductible_inr", "product_type"])) out.push("snapshot keys");
  for (const [k, v] of Object.entries(c)) {
    if (k.endsWith("_inr") && v !== null && !Number.isInteger(v)) out.push(`${k} not integer`);
  }
  return out;
}
