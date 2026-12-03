import { describe, expect, it } from "vitest";
import type { Quote } from "../src/api/types.ts";
import { AUTO_INPUT, DECLINED_INPUT, HEALTH_INPUT, HOME_INPUT } from "./support/data.ts";
import { createFakeGateway, scoreQuote } from "./support/fakeGateway.ts";

// The fake gateway is the test double for every UI test, so it must itself match context/04 and 02.
describe("fake gateway matches the contract it stands in for", () => {
  it("MOCK: scoring reproduces the five vectors in 04 section 1.5", () => {
    expect(scoreQuote(AUTO_INPUT)).toMatchObject({ score: 33, tier: "LOW", premium: 6_000 });
    expect(scoreQuote(HEALTH_INPUT)).toMatchObject({ score: 56, tier: "MEDIUM", premium: 20_250 });
    expect(scoreQuote(HOME_INPUT)).toMatchObject({ score: 57, tier: "MEDIUM", premium: 13_125 });
    expect(scoreQuote(DECLINED_INPUT)).toMatchObject({ score: 100, tier: "VERY_HIGH", premium: null, decision: "DECLINED" });
    const v5 = {
      ...HOME_INPUT,
      applicant_age: 30,
      prior_claims_count: 0,
      coverage_amount_inr: 1_001_000,
      deductible_inr: 20_000,
      risk_attributes: { property_age_years: 5, flood_zone: false },
    };
    expect(scoreQuote(v5)).toMatchObject({ score: 25, tier: "LOW", premium: 3_504 });
  });

  it("MOCK: enforces auth, roles, the error envelope and /internal 404", async () => {
    const gw = createFakeGateway();
    const call = (path: string, init: RequestInit = {}) => gw.fetch(`http://localhost:8000/api/v1${path}`, init);
    const body = async (r: Response) => (await r.json()) as { error: { code: string } };
    expect(await body(await call("/policies"))).toEqual({ error: { code: "UNAUTHENTICATED", message: expect.any(String) } });
    const alice = { headers: { Authorization: `Bearer ${gw.tokenFor("alice")}` } };
    expect((await call("/policies/stats", alice)).status).toBe(403);
    expect((await call("/policies/internal/x", alice)).status).toBe(404);
    expect((await call("/nope", alice)).status).toBe(404);
    const q = await gw.as("alice").post<Quote>("/quotes", AUTO_INPUT);
    expect((await call(`/quotes/${q.id}`, { headers: { Authorization: `Bearer ${gw.tokenFor("bob")}` } })).status).toBe(404); // foreign resource
    expect((await call(`/quotes/${q.id}`, { headers: { Authorization: `Bearer ${gw.tokenFor("admin")}` } })).status).toBe(200);
  });
});
