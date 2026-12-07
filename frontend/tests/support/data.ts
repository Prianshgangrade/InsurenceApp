import type { Claim, Policy, Quote, QuoteInput } from "../../src/api/types.ts";
import type { FakeGateway, UserKey } from "./fakeGateway.ts";

// Test vectors from context/04 section 1.5 (INR).
export const AUTO_INPUT: QuoteInput = {
  product_type: "AUTO",
  applicant_age: 30,
  prior_claims_count: 0,
  coverage_amount_inr: 500_000,
  deductible_inr: 10_000,
  risk_attributes: { vehicle_age_years: 5, annual_mileage: 12_000 }, // score 33 LOW, premium 6_000
};
export const HEALTH_INPUT: QuoteInput = {
  product_type: "HEALTH",
  applicant_age: 40,
  prior_claims_count: 1,
  coverage_amount_inr: 1_000_000,
  deductible_inr: 50_000,
  risk_attributes: { smoker: true, bmi: 31.0 }, // score 56 MEDIUM, premium 20_250
};
export const HOME_INPUT: QuoteInput = {
  product_type: "HOME",
  applicant_age: 45,
  prior_claims_count: 2,
  coverage_amount_inr: 3_000_000,
  deductible_inr: 30_000,
  risk_attributes: { property_age_years: 40, flood_zone: true }, // score 57 MEDIUM, premium 13_125
};
export const DECLINED_INPUT: QuoteInput = {
  product_type: "HEALTH",
  applicant_age: 66,
  prior_claims_count: 5,
  coverage_amount_inr: 1_000_000,
  deductible_inr: 20_000,
  risk_attributes: { smoker: true, bmi: 36.0 }, // score 100 VERY_HIGH -> declined
};

const CARD = { payment_method: { type: "CARD", token: "tok_test_visa" } };
export const todayIso = (gw: FakeGateway) => new Date(gw.now()).toISOString().slice(0, 10);

export async function createQuote(gw: FakeGateway, who: UserKey, input: QuoteInput = AUTO_INPUT) {
  return gw.as(who).post<Quote>("/quotes", input);
}
export async function buyPolicy(gw: FakeGateway, who: UserKey, input: QuoteInput = AUTO_INPUT) {
  const quote = await createQuote(gw, who, input);
  const policy = await gw.as(who).post<Policy>("/policies", { quote_id: quote.id });
  return { quote, policy };
}
/** Quote -> policy -> paid invoice -> ACTIVE policy (starting today). */
export async function activePolicy(gw: FakeGateway, who: UserKey, input: QuoteInput = AUTO_INPUT) {
  const { quote, policy } = await buyPolicy(gw, who, input);
  await gw.as(who).post(`/billing/invoices/${policy.invoice_id}/pay`, CARD);
  const active = await gw.as(who).get<Policy>(`/policies/${policy.id}`);
  return { quote, policy: active };
}
export async function submitClaim(
  gw: FakeGateway,
  who: UserKey,
  policy: Policy,
  overrides: Partial<{ claimed_amount_inr: number; claim_type: string; description: string; submission_id: string }> = {},
) {
  return gw.as(who).post<Claim>("/claims", {
    policy_id: policy.id,
    claim_type: "ACCIDENT",
    incident_date: todayIso(gw),
    description: "Rear-ended at a traffic light, bumper damaged.",
    claimed_amount_inr: 100_000,
    ...overrides,
  });
}
/** Fabricates `count` claims directly in the fake's store (for pagination tests), oldest first. */
export function seedClaims(gw: FakeGateway, policy: Policy, count: number, status: Claim["status"] = "SUBMITTED") {
  const out: Claim[] = [];
  for (let i = 0; i < count; i++) {
    const id = crypto.randomUUID();
    const at = new Date(gw.now() + (i + 1) * 1000).toISOString();
    const claim: Claim = {
      id,
      claim_number: `CLM-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      policy_id: policy.id,
      owner_user_id: policy.owner_user_id,
      status,
      submission_id: null,
      claim_type: "DAMAGE",
      incident_date: todayIso(gw),
      description: `Seeded claim number ${i + 1}`,
      claimed_amount_inr: 100_000 + i,
      approved_amount_inr: null,
      rejection_reason: null,
      reviewer_user_id: null,
      payout_id: null,
      policy_snapshot: { product_type: policy.product_type, coverage_amount_inr: policy.coverage_amount_inr, deductible_inr: policy.deductible_inr },
      status_history: [{ status: "SUBMITTED", changed_at: at, changed_by_user_id: policy.owner_user_id, note: null }],
      created_at: at,
      updated_at: at,
    };
    gw.state.claims.push(claim);
    out.push(claim);
  }
  return out;
}
/** Fabricates `count` ACTIVE policies for a user (for pagination tests). */
export function seedPolicies(gw: FakeGateway, owner: UserKey, count: number, base: Policy) {
  for (let i = 0; i < count; i++) {
    const id = crypto.randomUUID();
    gw.state.policies.push({ ...base, id, policy_number: `POL-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`, owner_user_id: gw.user(owner).id });
  }
}
/** Claim that has been approved (payout PENDING). */
export async function approvedClaim(gw: FakeGateway, who: UserKey, policy: Policy, amount = 90_000) {
  const claim = await submitClaim(gw, who, policy, { claimed_amount_inr: 100_000 });
  await gw.as("admin").post(`/claims/${claim.id}/review`);
  return gw.as("admin").post<Claim>(`/claims/${claim.id}/approve`, { approved_amount_inr: amount });
}
