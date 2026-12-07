/** Pure domain functions (CLAUDE.md working protocol 4): max payable, state machine, coverage decision,
 * mark-paid decision, serialization, events. No I/O. */

import { describe, expect, it } from "vitest";
import { ApiError } from "../src/errors.js";
import { assessmentRequest } from "../src/domain/assessment.js";
import { evaluateCoverage } from "../src/domain/coverage.js";
import { claimEvent } from "../src/domain/events.js";
import { decideMarkPaid } from "../src/domain/markPaid.js";
import { assertApprovedAmount, isValidApprovedAmount, maxPayableInr } from "../src/domain/payable.js";
import { TRANSITIONS, assertTransition, canTransition, isTerminal } from "../src/domain/stateMachine.js";
import { claimNumber, toClaim } from "../src/domain/serialize.js";
import { isValidIsoDate, isValidIsoDateTime } from "../src/domain/time.js";
import { CLAIM_STATUSES } from "../src/domain/types.js";
import type { ClaimRecord, ClaimStatus, Coverage } from "../src/domain/types.js";

function thrown(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("expected an ApiError");
}

const ALICE = "00000000-0000-4000-8000-0000000000a1";
const BOB = "00000000-0000-4000-8000-0000000000a2";

describe("max payable (04 §3.2)", () => {
  const snap = { coverage_amount_inr: 500_000, deductible_inr: 10_000 };

  it("CLM-011: claimed below coverage -> claimed - deductible", () => {
    expect(maxPayableInr(150_000, snap)).toBe(140_000);
  });

  it("CLM-011: claimed above coverage is capped at coverage before the deductible", () => {
    expect(maxPayableInr(800_000, snap)).toBe(490_000);
    expect(maxPayableInr(500_000, snap)).toBe(490_000);
  });

  it("CLM-011: claimed at or below the deductible -> 0 (never negative)", () => {
    expect(maxPayableInr(10_000, snap)).toBe(0);
    expect(maxPayableInr(5_000, snap)).toBe(0);
    expect(maxPayableInr(1, { coverage_amount_inr: 100_000, deductible_inr: 0 })).toBe(1);
  });

  it("CLM-011: zero deductible pays the full (capped) claim; result is an integer", () => {
    expect(maxPayableInr(123_457, { coverage_amount_inr: 1_000_000, deductible_inr: 0 })).toBe(123_457);
    expect(Number.isInteger(maxPayableInr(123_457, snap))).toBe(true);
  });

  it("CLM-011: valid approval is 1..max_payable; 0, max+1, fractions are invalid", () => {
    expect(isValidApprovedAmount(1, 140_000)).toBe(true);
    expect(isValidApprovedAmount(140_000, 140_000)).toBe(true);
    expect(isValidApprovedAmount(0, 140_000)).toBe(false);
    expect(isValidApprovedAmount(140_001, 140_000)).toBe(false);
    expect(isValidApprovedAmount(1.5, 140_000)).toBe(false);
    expect(isValidApprovedAmount(1, 0)).toBe(false); // max_payable 0 -> can only be rejected
  });

  it("CLM-011: assertApprovedAmount -> 422 APPROVED_AMOUNT_EXCEEDS_LIMIT", () => {
    for (const [amount, max] of [[0, 140_000], [140_001, 140_000], [1, 0]] as const) {
      const err = thrown(() => assertApprovedAmount(amount, max));
      expect([err.status, err.code]).toEqual([422, "APPROVED_AMOUNT_EXCEEDS_LIMIT"]);
    }
    expect(() => assertApprovedAmount(140_000, 140_000)).not.toThrow();
  });
});

describe("state machine (04 §3.1)", () => {
  const allowed = new Set(["SUBMITTED>UNDER_REVIEW", "UNDER_REVIEW>APPROVED", "UNDER_REVIEW>REJECTED", "APPROVED>PAID"]);

  it("CLM-015: exactly the four drawn edges are allowed; every other (from,to) pair -> 409", () => {
    let checked = 0;
    for (const from of CLAIM_STATUSES) {
      for (const to of CLAIM_STATUSES) {
        checked += 1;
        const key = `${from}>${to}`;
        expect(canTransition(from, to), key).toBe(allowed.has(key));
        if (allowed.has(key)) {
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          const err = thrown(() => assertTransition(from, to));
          expect([err.status, err.code], key).toEqual([409, "INVALID_STATE_TRANSITION"]);
        }
      }
    }
    expect(checked).toBe(25);
  });

  it("CLM-015: REJECTED and PAID are terminal, nothing else is", () => {
    expect(CLAIM_STATUSES.filter(isTerminal)).toEqual(["REJECTED", "PAID"]);
    expect(TRANSITIONS.REJECTED).toEqual([]);
    expect(TRANSITIONS.PAID).toEqual([]);
  });
});

function coverage(over: Partial<Coverage> = {}): Coverage {
  return {
    policy_id: "11111111-1111-4111-8111-111111111111",
    owner_user_id: ALICE,
    product_type: "AUTO",
    status: "ACTIVE",
    covered: true,
    reason: null,
    coverage_amount_inr: 500_000,
    deductible_inr: 10_000,
    start_date: "2026-11-01",
    end_date: "2027-10-31",
    ...over,
  };
}

describe("coverage decision (02 §4 POST /claims)", () => {
  it("CLM-006: Policy 404 or another owner -> 404 NOT_FOUND", () => {
    expect(thrown(() => evaluateCoverage(null, ALICE, 1)).status).toBe(404);
    const err = thrown(() => evaluateCoverage(coverage(), BOB, 1));
    expect([err.status, err.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("CLM-006: covered=false -> 422 with the reason as the error code", () => {
    const a = thrown(() => evaluateCoverage(coverage({ covered: false, reason: "POLICY_NOT_ACTIVE", status: "CANCELLED" }), ALICE, 1));
    expect([a.status, a.code]).toEqual([422, "POLICY_NOT_ACTIVE"]);
    const b = thrown(() => evaluateCoverage(coverage({ covered: false, reason: "INCIDENT_OUTSIDE_COVERAGE_PERIOD" }), ALICE, 1));
    expect([b.status, b.code]).toEqual([422, "INCIDENT_OUTSIDE_COVERAGE_PERIOD"]);
  });

  it("CLM-006: claimed > coverage -> 422 CLAIM_EXCEEDS_COVERAGE; claimed == coverage is fine", () => {
    const err = thrown(() => evaluateCoverage(coverage(), ALICE, 500_001));
    expect([err.status, err.code]).toEqual([422, "CLAIM_EXCEEDS_COVERAGE"]);
    expect(evaluateCoverage(coverage(), ALICE, 500_000)).toEqual({ product_type: "AUTO", coverage_amount_inr: 500_000, deductible_inr: 10_000 });
  });

  it("CLM-006: check order - ownership before coverage, coverage before amount", () => {
    const notOwnedAndInactive = coverage({ owner_user_id: BOB, covered: false, reason: "POLICY_NOT_ACTIVE" });
    expect(thrown(() => evaluateCoverage(notOwnedAndInactive, ALICE, 10_000_000)).code).toBe("NOT_FOUND");
    const inactiveAndTooMuch = coverage({ covered: false, reason: "POLICY_NOT_ACTIVE" });
    expect(thrown(() => evaluateCoverage(inactiveAndTooMuch, ALICE, 10_000_000)).code).toBe("POLICY_NOT_ACTIVE");
  });

  it("CLM-006: covered=false without a reason is a peer contract bug -> 502", () => {
    expect(thrown(() => evaluateCoverage(coverage({ covered: false, reason: null }), ALICE, 1)).status).toBe(502);
  });
});

describe("mark-paid decision (02 §4)", () => {
  const P1 = "22222222-2222-4222-8222-222222222222";
  const P2 = "33333333-3333-4333-8333-333333333333";

  it("CLM-016: APPROVED + same payout -> TRANSITION; PAID + same payout -> ALREADY_PAID", () => {
    expect(decideMarkPaid({ status: "APPROVED", payout_id: P1 }, P1)).toBe("TRANSITION");
    expect(decideMarkPaid({ status: "PAID", payout_id: P1 }, P1)).toBe("ALREADY_PAID");
  });

  it("CLM-016: not APPROVED/PAID -> 409 (checked before the payout id); mismatch -> 422", () => {
    for (const status of ["SUBMITTED", "UNDER_REVIEW", "REJECTED"] as ClaimStatus[]) {
      const err = thrown(() => decideMarkPaid({ status, payout_id: null }, P1));
      expect([err.status, err.code]).toEqual([409, "INVALID_STATE_TRANSITION"]);
    }
    for (const status of ["APPROVED", "PAID"] as ClaimStatus[]) {
      const err = thrown(() => decideMarkPaid({ status, payout_id: P1 }, P2));
      expect(err.status).toBe(422);
      expect(err.details?.[0]?.field).toBe("payout_id");
    }
  });
});

describe("serialization + events", () => {
  const record: ClaimRecord = {
    id: "abcdef12-3456-4789-8abc-def012345678",
    policy_id: "11111111-1111-4111-8111-111111111111",
    owner_user_id: ALICE,
    status: "SUBMITTED",
    claim_type: "ACCIDENT",
    incident_date: "2026-11-15",
    description: "Rear-ended at a junction.",
    claimed_amount_inr: 150_000,
    approved_amount_inr: null,
    rejection_reason: null,
    reviewer_user_id: null,
    payout_id: null,
    submission_id: null,
    policy_snapshot: { product_type: "AUTO", coverage_amount_inr: 500_000, deductible_inr: 10_000 },
    status_history: [{ status: "SUBMITTED", changed_at: new Date("2026-12-01T10:00:00Z"), changed_by_user_id: ALICE, note: null }],
    created_at: new Date("2026-12-01T10:00:00Z"),
    updated_at: new Date("2026-12-01T10:00:00Z"),
  };

  it("CLM-017: assessment request carries max_payable_inr = max(0, min(claimed, cover) - deductible)", () => {
    const req = (claimed: number) => assessmentRequest({ ...record, claimed_amount_inr: claimed, submission_id: "s" });
    expect(req(150_000).max_payable_inr).toBe(140_000);
    expect(req(600_000).max_payable_inr).toBe(490_000); // capped at the 500_000 cover, minus the 10_000 deductible
    expect(req(8_000).max_payable_inr).toBe(0); // never below 0
    expect(req(150_000)).toMatchObject({ claim_id: record.id, owner_user_id: ALICE, policy_id: record.policy_id, submission_id: "s" });
  });

  it("CLM-005: claim_number = CLM- + first 8 hex uppercase; timestamps ISO ms Z", () => {
    expect(claimNumber(record.id)).toBe("CLM-ABCDEF12");
    const wire = toClaim(record);
    expect(wire.claim_number).toBe("CLM-ABCDEF12");
    expect(wire.created_at).toBe("2026-12-01T10:00:00.000Z");
    expect(wire.status_history[0]?.changed_at).toBe("2026-12-01T10:00:00.000Z");
  });

  it("CLM-005: CLAIM_SUBMITTED event notifies the owner with from_status null", () => {
    const ev = claimEvent(record, null, "SUBMITTED", { id: ALICE, role: "CLIENT" });
    expect(ev).toMatchObject({
      event_type: "CLAIM_SUBMITTED",
      actor_user_id: ALICE,
      actor_role: "CLIENT",
      entity_type: "CLAIM",
      entity_id: record.id,
      recipient_user_id: ALICE,
      data: { from_status: null, to_status: "SUBMITTED" },
    });
    expect(ev.notification?.title.length).toBeGreaterThan(0);
    expect(ev.summary.length).toBeLessThanOrEqual(300);
  });

  it("CLM-004: date helpers reject impossible dates and accept ISO date-times", () => {
    expect(isValidIsoDate("2026-02-28")).toBe(true);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026-2-3")).toBe(false);
    expect(isValidIsoDateTime("2026-12-01T10:15:30.123Z")).toBe(true);
    expect(isValidIsoDateTime("2026-12-01T10:15:30+05:30")).toBe(true);
    expect(isValidIsoDateTime("2026-12-01 10:15:30")).toBe(false);
    expect(isValidIsoDateTime("2026-13-01T10:15:30Z")).toBe(false);
  });
});
