/** One focused API test per feature (CLM-002 … CLM-016), against the app factory with in-process peer fakes. */

import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { HttpRagClient } from "../src/clients/rag.js";
import { InMemoryClaimsRepository } from "../src/repo/memory.js";
import { INDEXES, MongoClaimsRepository, fromDoc, toDoc } from "../src/repo/mongo.js";
import {
  ADMIN_ID,
  ALICE_ID,
  BACKENDS,
  activePolicy,
  approvedClaim,
  claimBody,
  claimShapeProblems,
  headers,
  makeDeps,
  paidClaim,
  rejectedClaim,
  reviewedClaim,
  submitClaim,
  useBackend,
} from "./support/harness.js";

describe.each(BACKENDS)("%s", (backend) => {
  const ctx = useBackend(backend);

  it("CLM-002: X-Internal-Key guard, uniform errors, X-Request-Id echoed + forwarded", async () => {
    const c = ctx();
    for (const h of [{}, { "X-Internal-Key": "wrong" }]) {
      const res = await request(c.app).get("/claims").set(h);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: "UNAUTHENTICATED", message: expect.any(String) } });
    }
    const nf = await c.call("get", "/nope", "admin");
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe("NOT_FOUND");
    const bad = await request(c.app).post("/claims").set(headers("alice")).set("Content-Type", "application/json").send("{bad");
    expect([bad.status, bad.body.error.code]).toEqual([400, "BAD_REQUEST"]);
    const val = await c.call("post", "/claims", "alice", {});
    expect([val.status, val.body.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(val.body.error.details.length).toBeGreaterThan(0);
    const res = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id)).set("X-Request-Id", "req-123");
    expect(res.headers["x-request-id"]).toBe("req-123");
    expect(c.policy.calls.at(-1)?.requestId).toBe("req-123");
    expect(c.notify.events.at(-1)?.requestId).toBe("req-123");
    // 500 keeps the envelope and leaks no stack
    class Broken extends InMemoryClaimsRepository {
      override async stats(): Promise<never> {
        throw new Error("boom");
      }
    }
    const boom = await request(createApp(makeDeps(new Broken()).deps)).get("/claims/stats").set(headers("admin"));
    expect(boom.status).toBe(500);
    expect(boom.body).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  });

  it("CLM-003: indexes from 03 §4, idempotent bootstrap, _id is the UUID string exposed as id", async () => {
    const c = ctx();
    expect(INDEXES.map((i) => i.key)).toEqual([
      { owner_user_id: 1, created_at: -1 },
      { status: 1, created_at: -1 },
      { policy_id: 1 },
      { payout_id: 1 },
    ]);
    expect(INDEXES[3]?.options.sparse).toBe(true);
    await c.repo.bootstrap();
    await c.repo.bootstrap();
    const claim = await submitClaim(c);
    const stored = await c.repo.findById(claim.id);
    expect(stored?.id).toBe(claim.id);
    expect(toDoc(stored!)._id).toBe(claim.id);
    expect(fromDoc(toDoc(stored!))).toEqual(stored);
    if (c.mongo) {
      const raw = await c.mongo.db("claims_db").collection("claims").findOne({ _id: claim.id as never });
      expect(typeof raw?._id).toBe("string");
      const names = (await c.mongo.db("claims_db").collection("claims").indexes()).map((i) => i.name);
      for (const i of INDEXES) expect(names).toContain(i.options.name);
    }
  });

  it("CLM-004: POST /claims validation -> 422 VALIDATION_ERROR", async () => {
    const c = ctx();
    const cases = [
      { policy_id: "not-a-uuid" },
      { claim_type: "ALIENS" },
      { incident_date: "2026-12-02" }, // tomorrow (clock is 2026-12-01)
      { incident_date: "2026-02-30" },
      { description: "short" },
      { claimed_amount_inr: 0 },
      { claimed_amount_inr: 1500.5 },
      { approved_amount_inr: 1 },
    ];
    for (const over of cases) {
      const res = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id, over));
      expect([res.status, res.body.error.code], JSON.stringify(over)).toEqual([422, "VALIDATION_ERROR"]);
    }
    expect(c.policy.calls).toHaveLength(0);
  });

  it("CLM-005: submit stores policy snapshot, SUBMITTED, history[0], emits CLAIM_SUBMITTED", async () => {
    const c = ctx();
    const res = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id));
    expect(res.status).toBe(201);
    expect(claimShapeProblems(res.body)).toEqual([]);
    expect(res.body).toMatchObject({
      status: "SUBMITTED",
      owner_user_id: ALICE_ID,
      approved_amount_inr: null,
      payout_id: null,
      reviewer_user_id: null,
      policy_snapshot: { product_type: "AUTO", coverage_amount_inr: 500_000, deductible_inr: 10_000 },
    });
    expect(res.body.claim_number).toMatch(/^CLM-[0-9A-F]{8}$/);
    expect(res.body.status_history.map((h: { status: string }) => h.status)).toEqual(["SUBMITTED"]);
    const [ev] = c.notify.ofType("CLAIM_SUBMITTED");
    expect(ev).toMatchObject({ entity_type: "CLAIM", entity_id: res.body.id, recipient_user_id: ALICE_ID });
    expect(ev?.notification).not.toBeNull();
  });

  it("CLM-006: 404 missing/not owned; POLICY_NOT_ACTIVE; INCIDENT_OUTSIDE_COVERAGE_PERIOD; CLAIM_EXCEEDS_COVERAGE", async () => {
    const c = ctx();
    const pending = c.policy.add(activePolicy(ALICE_ID, { status: "PENDING_PAYMENT", start_date: null, end_date: null }));
    const expectations: [string, Record<string, unknown>, number, string][] = [
      ["bob", {}, 404, "NOT_FOUND"],
      ["alice", { policy_id: "99999999-9999-4999-8999-999999999999" }, 404, "NOT_FOUND"],
      ["alice", { policy_id: pending.id }, 422, "POLICY_NOT_ACTIVE"],
      ["alice", { incident_date: "2026-10-31" }, 422, "INCIDENT_OUTSIDE_COVERAGE_PERIOD"],
      ["alice", { claimed_amount_inr: 500_001 }, 422, "CLAIM_EXCEEDS_COVERAGE"],
    ];
    for (const [who, over, status, code] of expectations) {
      const res = await c.call("post", "/claims", who as "alice", claimBody(c.alicePolicy.id, over));
      expect([res.status, res.body.error.code], code).toEqual([status, code]);
    }
    expect((await c.repo.list({}, 1, 100)).total).toBe(0);
  });

  it("CLM-007: ADMIN -> 403; Policy down -> 502, timeout -> 504, nothing persisted", async () => {
    const c = ctx();
    const admin = await c.call("post", "/claims", "admin", claimBody(c.alicePolicy.id));
    expect([admin.status, admin.body.error.code]).toEqual([403, "FORBIDDEN"]);
    for (const [mode, status, code] of [["down", 502, "UPSTREAM_UNAVAILABLE"], ["timeout", 504, "UPSTREAM_TIMEOUT"]] as const) {
      c.policy.mode = mode;
      const res = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id));
      expect([res.status, res.body.error.code]).toEqual([status, code]);
    }
    expect((await c.repo.list({}, 1, 100)).total).toBe(0);
    expect(c.notify.events).toHaveLength(0);
  });

  it("CLM-008: list own/all with filters + pagination; GET by id 404 for non-owner", async () => {
    const c = ctx();
    const a1 = await submitClaim(c);
    await submitClaim(c);
    const bobPolicy = c.policy.add(activePolicy("00000000-0000-4000-8000-0000000000a2"));
    const b1 = (await c.call("post", "/claims", "bob", claimBody(bobPolicy.id))).body;
    const mine = await c.call("get", "/claims", "alice");
    expect(mine.body).toMatchObject({ page: 1, page_size: 20, total: 2 });
    const spoof = await c.call("get", `/claims?owner_user_id=${b1.owner_user_id}`, "alice");
    expect(spoof.body.total).toBe(2);
    const all = await c.call("get", "/claims?page=2&page_size=1", "admin");
    expect(all.body).toMatchObject({ page: 2, page_size: 1, total: 3 });
    expect(all.body.items).toHaveLength(1);
    expect((await c.call("get", `/claims?owner_user_id=${b1.owner_user_id}`, "admin")).body.total).toBe(1);
    expect((await c.call("get", `/claims?policy_id=${bobPolicy.id}`, "admin")).body.total).toBe(1);
    expect((await c.call("get", "/claims?status=PAID", "admin")).body.total).toBe(0);
    expect((await c.call("get", "/claims?page_size=101", "admin")).status).toBe(422);
    expect((await c.call("get", `/claims/${a1.id}`, "alice")).status).toBe(200);
    expect((await c.call("get", `/claims/${a1.id}`, "admin")).status).toBe(200);
    const foreign = await c.call("get", `/claims/${a1.id}`, "bob");
    expect([foreign.status, foreign.body.error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("CLM-009: GET /claims/stats (ADMIN only, before /{id})", async () => {
    const c = ctx();
    await submitClaim(c);
    await paidClaim(c);
    const res = await c.call("get", "/claims/stats", "admin");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      total: 2,
      by_status: { SUBMITTED: 1, UNDER_REVIEW: 0, APPROVED: 0, REJECTED: 0, PAID: 1 },
      total_claimed_inr: 300_000,
      total_approved_inr: 140_000,
      total_paid_inr: 140_000,
    });
    const client = await c.call("get", "/claims/stats", "alice");
    expect([client.status, client.body.error.code]).toEqual([403, "FORBIDDEN"]);
  });

  it("CLM-010: review SUBMITTED -> UNDER_REVIEW; 409 otherwise; CLIENT 403", async () => {
    const c = ctx();
    const claim = await submitClaim(c);
    expect((await c.call("post", `/claims/${claim.id}/review`, "alice", {})).status).toBe(403);
    const res = await c.call("post", `/claims/${claim.id}/review`, "admin", { note: "starting review" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "UNDER_REVIEW", reviewer_user_id: ADMIN_ID });
    expect(res.body.status_history[1]).toMatchObject({ status: "UNDER_REVIEW", changed_by_user_id: ADMIN_ID, note: "starting review" });
    expect(c.notify.ofType("CLAIM_UNDER_REVIEW")[0]?.data).toMatchObject({ from_status: "SUBMITTED", to_status: "UNDER_REVIEW" });
    const again = await c.call("post", `/claims/${claim.id}/review`, "admin", {});
    expect([again.status, again.body.error.code]).toEqual([409, "INVALID_STATE_TRANSITION"]);
  });

  it("CLM-011: approve enforces max payable over HTTP (140_000 ok boundary, 140_001 rejected)", async () => {
    const c = ctx();
    const claim = await reviewedClaim(c);
    const over = await c.call("post", `/claims/${claim.id}/approve`, "admin", { approved_amount_inr: 140_001 });
    expect([over.status, over.body.error.code]).toEqual([422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"]);
    expect((await c.call("post", `/claims/${claim.id}/approve`, "admin", { approved_amount_inr: 140_000 })).status).toBe(200);
  });

  it("CLM-012: approve creates the payout first, then CAS UNDER_REVIEW -> APPROVED; emits CLAIM_APPROVED", async () => {
    const c = ctx();
    const claim = await reviewedClaim(c);
    const res = await c.call("post", `/claims/${claim.id}/approve`, "admin", { approved_amount_inr: 140_000, note: "ok" });
    expect(res.status).toBe(200);
    const payout = c.billing.payouts.get(claim.id);
    expect(c.billing.calls[0]?.req).toEqual({ claim_id: claim.id, policy_id: c.alicePolicy.id, owner_user_id: ALICE_ID, amount_inr: 140_000 });
    expect(res.body).toMatchObject({ status: "APPROVED", approved_amount_inr: 140_000, payout_id: payout?.id, reviewer_user_id: ADMIN_ID });
    const [ev] = c.notify.ofType("CLAIM_APPROVED");
    expect(ev).toMatchObject({ recipient_user_id: ALICE_ID, data: { from_status: "UNDER_REVIEW", to_status: "APPROVED" } });
  });

  it("CLM-013: approve errors 409 / 422 / Billing 502-504 leave the claim UNDER_REVIEW", async () => {
    const c = ctx();
    const submitted = await submitClaim(c);
    const s = await c.call("post", `/claims/${submitted.id}/approve`, "admin", { approved_amount_inr: 1000 });
    expect([s.status, s.body.error.code]).toEqual([409, "INVALID_STATE_TRANSITION"]);
    const claim = await reviewedClaim(c);
    for (const [body, status, code] of [
      [{ approved_amount_inr: 0 }, 422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"],
      [{ approved_amount_inr: 140_001 }, 422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"],
      [{ approved_amount_inr: -5 }, 422, "VALIDATION_ERROR"],
    ] as const) {
      const res = await c.call("post", `/claims/${claim.id}/approve`, "admin", body);
      expect([res.status, res.body.error.code]).toEqual([status, code]);
    }
    for (const [mode, status] of [["down", 502], ["timeout", 504], ["bad4xx", 502]] as const) {
      c.billing.mode = mode;
      expect((await c.call("post", `/claims/${claim.id}/approve`, "admin", { approved_amount_inr: 1000 })).status).toBe(status);
    }
    const still = await c.call("get", `/claims/${claim.id}`, "admin");
    expect(still.body).toMatchObject({ status: "UNDER_REVIEW", payout_id: null, approved_amount_inr: null });
  });

  it("CLM-014: reject UNDER_REVIEW -> REJECTED with reason; 10..500 chars; 409 otherwise", async () => {
    const c = ctx();
    const submitted = await submitClaim(c);
    const early = await c.call("post", `/claims/${submitted.id}/reject`, "admin", { reason: "not a valid reason yet" });
    expect(early.status).toBe(409);
    const claim = await reviewedClaim(c);
    expect((await c.call("post", `/claims/${claim.id}/reject`, "admin", { reason: "too short" })).status).toBe(422);
    const res = await c.call("post", `/claims/${claim.id}/reject`, "admin", { reason: "Policy exclusion applies to this loss." });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "REJECTED", rejection_reason: "Policy exclusion applies to this loss." });
    expect(c.notify.ofType("CLAIM_REJECTED")[0]?.recipient_user_id).toBe(ALICE_ID);
    const again = await c.call("post", `/claims/${claim.id}/reject`, "admin", { reason: "rejecting again, not allowed" });
    expect([again.status, again.body.error.code]).toEqual([409, "INVALID_STATE_TRANSITION"]);
  });

  it("CLM-015: every action not allowed from the current status -> 409; REJECTED and PAID are terminal", async () => {
    const c = ctx();
    const actions = {
      review: {},
      approve: { approved_amount_inr: 1000 },
      reject: { reason: "a sufficiently long reason" },
    } as const;
    const allowed: Record<string, string[]> = { SUBMITTED: ["review"], UNDER_REVIEW: ["approve", "reject"], APPROVED: [], REJECTED: [], PAID: [] };
    const make = {
      SUBMITTED: () => submitClaim(c),
      UNDER_REVIEW: () => reviewedClaim(c),
      APPROVED: () => approvedClaim(c),
      REJECTED: () => rejectedClaim(c),
      PAID: () => paidClaim(c),
    };
    for (const [status, mk] of Object.entries(make)) {
      for (const [action, body] of Object.entries(actions)) {
        if (allowed[status]?.includes(action)) continue;
        const claim = await mk();
        const res = await c.call("post", `/claims/${claim.id}/${action}`, "admin", body);
        expect([res.status, res.body.error.code], `${status} ${action}`).toEqual([409, "INVALID_STATE_TRANSITION"]);
      }
      if (status !== "APPROVED" && status !== "PAID") {
        const claim = await mk();
        const res = await c.call("post", `/internal/claims/${claim.id}/mark-paid`, "internal", {
          payout_id: "44444444-4444-4444-8444-444444444444",
          paid_at: "2026-12-01T12:00:00.000Z",
        });
        expect(res.status, `${status} mark-paid`).toBe(409);
      }
    }
  });

  it("CLM-016: mark-paid APPROVED -> PAID, idempotent, 409/422; parallel approvals -> exactly one wins", async () => {
    const c = ctx();
    const claim = await approvedClaim(c);
    const body = { payout_id: claim.payout_id, paid_at: "2026-12-01T12:00:00.000Z" };
    const wrong = await c.call("post", `/internal/claims/${claim.id}/mark-paid`, "internal", { ...body, payout_id: "44444444-4444-4444-8444-444444444444" });
    expect(wrong.status).toBe(422);
    const res = await c.call("post", `/internal/claims/${claim.id}/mark-paid`, "internal", body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("PAID");
    expect(res.body.status_history.at(-1)).toMatchObject({ status: "PAID", changed_by_user_id: null });
    const replay = await c.call("post", `/internal/claims/${claim.id}/mark-paid`, "internal", body);
    expect(replay.status).toBe(200);
    expect(replay.body.status_history).toHaveLength(4);
    const paidEvents = c.notify.ofType("CLAIM_PAID");
    expect(paidEvents).toHaveLength(1);
    expect(paidEvents[0]).toMatchObject({ actor_role: "SYSTEM", actor_user_id: null });
    const missing = await c.call("post", "/internal/claims/55555555-5555-4555-8555-555555555555/mark-paid", "internal", body);
    expect(missing.status).toBe(404);

    // Compare-and-set: two concurrent approvals of the same claim
    const target = await reviewedClaim(c);
    c.billing.delayMs = 30; // both requests pass the 409 check before either writes
    const results = await Promise.all([
      c.call("post", `/claims/${target.id}/approve`, "admin", { approved_amount_inr: 1000 }),
      c.call("post", `/claims/${target.id}/approve`, "admin", { approved_amount_inr: 1000 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const final = await c.call("get", `/claims/${target.id}`, "admin");
    expect(final.body.status_history.filter((h: { status: string }) => h.status === "APPROVED")).toHaveLength(1);
  });

  const SUBMISSION = "66666666-6666-4666-8666-666666666666";

  it("CLM-017: POST /claims stores submission_id and asks Rag for an assessment, best-effort", async () => {
    const c = ctx();
    const res = await c
      .call("post", "/claims", "alice", claimBody(c.alicePolicy.id, { submission_id: SUBMISSION }))
      .set("X-Request-Id", "req-clm-017");
    expect(res.status).toBe(201);
    expect(claimShapeProblems(res.body)).toEqual([]);
    expect(res.body.submission_id).toBe(SUBMISSION);
    expect((await c.call("get", `/claims/${res.body.id}`, "alice")).body.submission_id).toBe(SUBMISSION);
    expect(c.rag.calls).toHaveLength(1);
    expect(c.rag.calls[0]).toEqual({
      requestId: "req-clm-017",
      req: {
        claim_id: res.body.id,
        owner_user_id: ALICE_ID,
        policy_id: c.alicePolicy.id,
        submission_id: SUBMISSION,
        claim_type: "ACCIDENT",
        incident_date: "2026-11-15",
        description: "Rear-ended at a junction; bumper and boot damaged.",
        claimed_amount_inr: 150_000,
        max_payable_inr: 140_000, // min(150_000, 500_000) - deductible 10_000
      },
    });

    // No submission: the claim is still created (submission_id null) and Rag is still asked; the amount is never below 0.
    const bare = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id, { claimed_amount_inr: 8_000 }));
    expect(bare.status).toBe(201);
    expect(bare.body.submission_id).toBeNull();
    expect(c.rag.calls[1]?.req).toMatchObject({ claim_id: bare.body.id, submission_id: null, max_payable_inr: 0 });

    // Bad ids are validation errors; nothing is persisted or sent.
    for (const bad of ["not-a-uuid", "ABCDEF12-3456-4789-8ABC-DEF012345678", 7]) {
      const r = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id, { submission_id: bad }));
      expect([r.status, r.body.error.code, r.body.error.details[0].field]).toEqual([422, "VALIDATION_ERROR", "submission_id"]);
    }
    expect(c.rag.calls).toHaveLength(2);

    // Rag down / timing out / answering 4xx must not change the response: 201, claim stored.
    for (const mode of ["down", "timeout", "bad4xx"] as const) {
      c.rag.mode = mode;
      const r = await c.call("post", "/claims", "alice", claimBody(c.alicePolicy.id, { submission_id: SUBMISSION }));
      expect([mode, r.status]).toEqual([mode, 201]);
      expect((await c.call("get", `/claims/${r.body.id}`, "alice")).status).toBe(200);
    }
    expect((await c.repo.list({}, 1, 100)).total).toBe(5);
  });

  it("CLM-018: POST /claims/{id}/assessment (ADMIN) re-runs the request; Rag failures are surfaced", async () => {
    const c = ctx();
    const claim = await submitClaim(c, { submission_id: SUBMISSION });
    c.rag.calls.length = 0;

    const ok = await c.call("post", `/claims/${claim.id}/assessment`, "admin");
    expect([ok.status, ok.body]).toEqual([202, { claim_id: claim.id, state: "RUNNING" }]);
    const again = await c.call("post", `/claims/${claim.id}/assessment`, "admin", {});
    expect(again.status).toBe(202);
    expect(c.rag.calls).toHaveLength(2);
    expect(c.rag.calls[0]?.req).toMatchObject({ claim_id: claim.id, submission_id: SUBMISSION, max_payable_inr: 140_000 });
    expect(c.rag.calls[1]?.req).toEqual(c.rag.calls[0]?.req); // same claim -> same request

    // 401 / 403 / 404 / 422 (check order 02 §0)
    const none = await c.call("post", `/claims/${claim.id}/assessment`, "none");
    expect([none.status, none.body.error.code]).toEqual([401, "UNAUTHENTICATED"]);
    for (const who of ["alice", "bob"] as const) {
      const r = await c.call("post", `/claims/${claim.id}/assessment`, who);
      expect([r.status, r.body.error.code]).toEqual([403, "FORBIDDEN"]);
    }
    const forbiddenFirst = await c.call("post", "/claims/77777777-7777-4777-8777-777777777777/assessment", "alice");
    expect(forbiddenFirst.status).toBe(403);
    for (const id of ["77777777-7777-4777-8777-777777777777", "not-a-uuid"]) {
      const r = await c.call("post", `/claims/${id}/assessment`, "admin");
      expect([r.status, r.body.error.code]).toEqual([404, "NOT_FOUND"]);
    }
    const unknownField = await c.call("post", `/claims/${claim.id}/assessment`, "admin", { note: "x" });
    expect([unknownField.status, unknownField.body.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(c.rag.calls).toHaveLength(2);

    // Rag failures surface: down -> 502, timeout -> 504, unexpected 4xx -> 502
    for (const [mode, status, code] of [
      ["down", 502, "UPSTREAM_UNAVAILABLE"],
      ["timeout", 504, "UPSTREAM_TIMEOUT"],
      ["bad4xx", 502, "UPSTREAM_UNAVAILABLE"],
    ] as const) {
      c.rag.mode = mode;
      const r = await c.call("post", `/claims/${claim.id}/assessment`, "admin");
      expect([mode, r.status, r.body.error.code]).toEqual([mode, status, code]);
    }

    // The recommendation never changes a claim.
    const after = await c.call("get", `/claims/${claim.id}`, "admin");
    expect(after.body).toMatchObject({ status: "SUBMITTED", approved_amount_inr: null });
    expect(after.body.status_history).toHaveLength(1);
  });
});

describe("real Rag HTTP client", () => {
  const req = {
    claim_id: "88888888-8888-4888-8888-888888888888",
    owner_user_id: ALICE_ID,
    policy_id: "99999999-9999-4999-8999-999999999999",
    submission_id: null,
    claim_type: "THEFT" as const,
    incident_date: "2026-11-15",
    description: "Vehicle stolen from the car park overnight.",
    claimed_amount_inr: 100_000,
    max_payable_inr: 90_000,
  };
  const client = (status: number, body: unknown) => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { seen, rag: new HttpRagClient({ baseUrl: "http://rag.test/", internalKey: "k", timeoutMs: 1000, fetchImpl }) };
  };

  it("CLM-018: 202 -> accepted body; any other status or a different claim_id -> 502; sends key + request id", async () => {
    const ok = client(202, { claim_id: req.claim_id, state: "RUNNING" });
    await expect(ok.rag.requestAssessment(req, { requestId: "r-1" })).resolves.toEqual({ claim_id: req.claim_id, state: "RUNNING" });
    expect(ok.seen[0]?.url).toBe("http://rag.test/internal/claim-assessments");
    expect(ok.seen[0]?.init.headers).toMatchObject({ "X-Internal-Key": "k", "X-Request-Id": "r-1" });
    expect(JSON.parse(String(ok.seen[0]?.init.body))).toEqual(req);
    for (const [status, body] of [[422, { error: { code: "SUBMISSION_MISMATCH" } }], [200, { claim_id: req.claim_id, state: "RUNNING" }], [202, { claim_id: "other", state: "RUNNING" }], [503, {}]] as const) {
      await expect(client(status, body).rag.requestAssessment(req, { requestId: "r-2" })).rejects.toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
    }
  });
});

describe("real Mongo repository factory", () => {
  it("CLM-003: MongoClaimsRepository is constructible from the service URL", async () => {
    const repo = MongoClaimsRepository.fromUrl("mongodb://claims_svc:claims_pw@127.0.0.1:1/claims_db?authSource=claims_db");
    await repo.close();
    expect(repo).toBeInstanceOf(MongoClaimsRepository);
  });
});

describe.each(BACKENDS)("%s: internal routes for the agents service", (backend) => {
  const ctx = useBackend(backend);
  /** A HEALTH policy with no deductible, so a small claim is fully payable. */
  const smallPolicy = (c: ReturnType<typeof ctx>, product: "AUTO" | "HEALTH" | "HOME" = "HEALTH") =>
    c.policy.add(activePolicy(ALICE_ID, { product_type: product, coverage_amount_inr: 500_000, deductible_inr: 0 }));

  it("CLM-019: GET /internal/claims lists claims newest first, filtered by status and owner, key only", async () => {
    const c = ctx();
    const first = await submitClaim(c);
    const second = await submitClaim(c, { claimed_amount_inr: 20_000 });
    await c.call("post", `/claims/${first.id}/review`, "admin", {});
    const all = await c.call("get", "/internal/claims", "internal");
    expect(all.status).toBe(200);
    expect(all.body.items.map((x: { id: string }) => x.id)).toEqual([second.id, first.id]);
    const submitted = await c.call("get", "/internal/claims?status=SUBMITTED&limit=5", "internal");
    expect(submitted.body.items.map((x: { id: string }) => x.id)).toEqual([second.id]);
    const mine = await c.call("get", `/internal/claims?owner_user_id=${ALICE_ID}`, "internal");
    expect(mine.body.items).toHaveLength(2);
    const nobody = await c.call("get", `/internal/claims?owner_user_id=${ADMIN_ID}`, "internal");
    expect(nobody.body.items).toEqual([]);
    expect((await c.call("get", "/internal/claims?limit=201", "internal")).status).toBe(422);
    expect((await c.call("get", "/internal/claims?status=NOPE", "internal")).status).toBe(422);
    const noKey = await request(c.app).get("/internal/claims");
    expect(noKey.status).toBe(401);
  });

  it("CLM-020: auto-approve moves a small SUBMITTED claim to APPROVED as SYSTEM, with payout and both events", async () => {
    const c = ctx();
    const policy = smallPolicy(c);
    const claim = await submitClaim(c, { policy_id: policy.id, claimed_amount_inr: 20_000 });
    const note = "Approved automatically by the admin copilot.";
    const res = await c.call("post", `/internal/claims/${claim.id}/auto-approve`, "internal", { approved_amount_inr: 20_000, note });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "APPROVED", approved_amount_inr: 20_000, reviewer_user_id: null });
    expect(res.body.payout_id).toBe(c.billing.payouts.get(claim.id)?.id);
    expect(res.body.status_history.slice(1)).toMatchObject([
      { status: "UNDER_REVIEW", changed_by_user_id: null, note: "Reviewed automatically by the admin copilot." },
      { status: "APPROVED", changed_by_user_id: null, note },
    ]);
    for (const type of ["CLAIM_UNDER_REVIEW", "CLAIM_APPROVED"]) {
      expect(c.notify.ofType(type)).toMatchObject([{ actor_role: "SYSTEM", actor_user_id: null, recipient_user_id: ALICE_ID }]);
    }
    // a decided claim is not SUBMITTED any more
    const again = await c.call("post", `/internal/claims/${claim.id}/auto-approve`, "internal", { approved_amount_inr: 20_000, note });
    expect([again.status, again.body.error.code]).toEqual([409, "INVALID_STATE_TRANSITION"]);
  });

  it("CLM-020: auto-approve refuses over-limit, over-payable, non-SUBMITTED claims; a Billing failure leaves UNDER_REVIEW", async () => {
    const c = ctx();
    const note = "Approved automatically by the admin copilot.";
    const auto = smallPolicy(c, "AUTO");
    const overAuto = await submitClaim(c, { policy_id: auto.id, claimed_amount_inr: 5_001 });
    const r1 = await c.call("post", `/internal/claims/${overAuto.id}/auto-approve`, "internal", { approved_amount_inr: 5_001, note });
    expect([r1.status, r1.body.error.code]).toEqual([422, "AUTO_APPROVAL_LIMIT_EXCEEDED"]);
    const atLimit = await submitClaim(c, { policy_id: auto.id, claimed_amount_inr: 5_000 });
    const tooMuch = await c.call("post", `/internal/claims/${atLimit.id}/auto-approve`, "internal", { approved_amount_inr: 5_001, note });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"]);
    const home = smallPolicy(c, "HOME");
    const homeClaim = await submitClaim(c, { policy_id: home.id, claimed_amount_inr: 50_000 });
    expect((await c.call("post", `/internal/claims/${homeClaim.id}/auto-approve`, "internal", { approved_amount_inr: 50_000, note })).status).toBe(200);
    // the alice default AUTO policy has a 10,000 deductible: nothing is payable on a 5,000 claim
    const deductible = await submitClaim(c, { claimed_amount_inr: 5_000 });
    const zero = await c.call("post", `/internal/claims/${deductible.id}/auto-approve`, "internal", { approved_amount_inr: 1, note });
    expect([zero.status, zero.body.error.code]).toEqual([422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"]);
    const reviewed = await reviewedClaim(c, { policy_id: home.id, claimed_amount_inr: 1_000 });
    const r2 = await c.call("post", `/internal/claims/${reviewed.id}/auto-approve`, "internal", { approved_amount_inr: 1_000, note });
    expect(r2.status).toBe(409);
    expect((await c.call("post", "/internal/claims/55555555-5555-4555-8555-555555555555/auto-approve", "internal", { approved_amount_inr: 1, note })).status).toBe(404);
    expect((await c.call("post", `/internal/claims/${atLimit.id}/auto-approve`, "internal", { approved_amount_inr: 1 })).status).toBe(422);

    const health = smallPolicy(c);
    const pending = await submitClaim(c, { policy_id: health.id, claimed_amount_inr: 9_000 });
    c.billing.mode = "down";
    const failed = await c.call("post", `/internal/claims/${pending.id}/auto-approve`, "internal", { approved_amount_inr: 9_000, note });
    expect(failed.status).toBe(502);
    const after = await c.call("get", `/claims/${pending.id}`, "admin");
    expect(after.body.status).toBe("UNDER_REVIEW");
  });
});
