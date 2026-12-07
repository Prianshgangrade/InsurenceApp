/** In-process peer fakes returning the exact 02 shapes, with the failure modes the real HTTP clients produce
 * (down -> 502 UPSTREAM_UNAVAILABLE, timeout -> 504 UPSTREAM_TIMEOUT, unexpected 4xx -> 502). */

import { randomUUID } from "node:crypto";
import type { BillingClient } from "../../src/clients/billing.js";
import type { CallContext } from "../../src/clients/http.js";
import type { NotifyClient } from "../../src/clients/notify.js";
import type { PolicyClient } from "../../src/clients/policy.js";
import type { RagClient } from "../../src/clients/rag.js";
import { upstreamTimeout, upstreamUnavailable } from "../../src/errors.js";
import type {
  AssessmentAccepted,
  AssessmentRequest,
  Coverage,
  CreatePayoutRequest,
  EventIn,
  Payout,
  ProductType,
} from "../../src/domain/types.js";

export type PeerMode = "ok" | "down" | "timeout" | "bad4xx";

function fail(peer: string, mode: PeerMode): never {
  if (mode === "timeout") throw upstreamTimeout(`${peer} service timed out after 5000 ms`);
  if (mode === "bad4xx") throw upstreamUnavailable(`${peer} service rejected the call (HTTP 422)`);
  throw upstreamUnavailable(`${peer} service is unreachable`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Policy as stored by the Policy service (status is the stored one; EXPIRED is derived). */
export interface FakePolicyRecord {
  id: string;
  owner_user_id: string;
  product_type: ProductType;
  status: "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED";
  coverage_amount_inr: number;
  deductible_inr: number;
  start_date: string | null;
  end_date: string | null;
}

/** Coverage computed per 04 §2: covered iff stored ACTIVE and start <= incident <= end. */
export function coverageOf(p: FakePolicyRecord, incidentDate: string, todayUtc: string): Coverage {
  const active = p.status === "ACTIVE";
  const inTerm = p.start_date !== null && p.end_date !== null && p.start_date <= incidentDate && incidentDate <= p.end_date;
  const expired = active && p.end_date !== null && p.end_date < todayUtc;
  return {
    policy_id: p.id,
    owner_user_id: p.owner_user_id,
    product_type: p.product_type,
    status: expired ? "EXPIRED" : p.status,
    covered: active && inTerm,
    reason: !active ? "POLICY_NOT_ACTIVE" : inTerm ? null : "INCIDENT_OUTSIDE_COVERAGE_PERIOD",
    coverage_amount_inr: p.coverage_amount_inr,
    deductible_inr: p.deductible_inr,
    start_date: p.start_date,
    end_date: p.end_date,
  };
}

export class FakePolicy implements PolicyClient {
  readonly policies = new Map<string, FakePolicyRecord>();
  readonly calls: { policyId: string; incidentDate: string; requestId: string }[] = [];
  mode: PeerMode = "ok";
  todayUtc = "2026-12-01";

  add(p: FakePolicyRecord): FakePolicyRecord {
    this.policies.set(p.id, p);
    return p;
  }

  async getCoverage(policyId: string, incidentDate: string, ctx: CallContext): Promise<Coverage | null> {
    this.calls.push({ policyId, incidentDate, requestId: ctx.requestId });
    if (this.mode !== "ok") fail("policy", this.mode);
    const p = this.policies.get(policyId);
    return p ? coverageOf(p, incidentDate, this.todayUtc) : null;
  }
}

export class FakeBilling implements BillingClient {
  readonly payouts = new Map<string, Payout>(); // by claim_id (idempotency key)
  readonly calls: { req: CreatePayoutRequest; requestId: string }[] = [];
  mode: PeerMode = "ok";
  delayMs = 0;

  async createPayout(req: CreatePayoutRequest, ctx: CallContext): Promise<Payout> {
    this.calls.push({ req, requestId: ctx.requestId });
    if (this.delayMs > 0) await sleep(this.delayMs);
    if (this.mode !== "ok") fail("billing", this.mode);
    const existing = this.payouts.get(req.claim_id);
    if (existing) return existing;
    const id = randomUUID();
    const payout: Payout = {
      id,
      payout_number: `PAY-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      claim_id: req.claim_id,
      policy_id: req.policy_id,
      owner_user_id: req.owner_user_id,
      amount_inr: req.amount_inr,
      currency: "INR",
      status: "PENDING",
      paid_at: null,
      claim_synced: false,
      created_at: new Date().toISOString(),
    };
    this.payouts.set(req.claim_id, payout);
    return payout;
  }
}

/** Rag's call (K): answers the exact 202 shape `{claim_id, state: "RUNNING"}`; records every request received. */
export class FakeRag implements RagClient {
  readonly calls: { req: AssessmentRequest; requestId: string }[] = [];
  mode: PeerMode = "ok";

  async requestAssessment(req: AssessmentRequest, ctx: CallContext): Promise<AssessmentAccepted> {
    this.calls.push({ req: structuredClone(req), requestId: ctx.requestId });
    if (this.mode !== "ok") fail("rag", this.mode);
    return { claim_id: req.claim_id, state: "RUNNING" };
  }
}

export class FakeNotify implements NotifyClient {
  readonly events: { event: EventIn; requestId: string }[] = [];
  /** When true, behaves like an unreachable Notify; the real client swallows that, so emit still resolves. */
  down = false;

  async emit(event: EventIn, ctx: CallContext): Promise<void> {
    if (this.down) return;
    this.events.push({ event: structuredClone(event), requestId: ctx.requestId });
  }

  ofType(type: string): EventIn[] {
    return this.events.filter((e) => e.event.event_type === type).map((e) => e.event);
  }
}
