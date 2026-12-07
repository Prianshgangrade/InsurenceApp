import { describe, expect, it } from "vitest";
import type { ClaimAssessment, ClaimSubmission, Quote } from "../src/api/types.ts";
import { activePolicy, AUTO_INPUT, DECLINED_INPUT, HEALTH_INPUT, HOME_INPUT, submitClaim, todayIso } from "./support/data.ts";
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

  it("MOCK: claim-document routes follow 02 section 8.1 (check order, ownership, raw bytes in and out, admin-only assessment)", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const call = (who: "alice" | "bob" | "admin", method: string, path: string, init: { body?: Uint8Array; type?: string } = {}) =>
      gw.fetch(`http://localhost:8000/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${gw.tokenFor(who)}`, ...(init.type ? { "Content-Type": init.type } : {}) },
        body: init.body as BodyInit | undefined,
      });
    const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
    const sub = await gw.as("alice").post<ClaimSubmission>("/rag/claim-submissions", { policy_id: policy.id, claim_type: "ACCIDENT", incident_date: todayIso(gw) });
    expect(sub).toMatchObject({ status: "OPEN", checklist_status: "READY", complete: false });
    expect(sub.requirements.map((r) => r.code)).toEqual(["photo-id", "registration-certificate-rc", "photos-of-the-damage", "repair-estimate", "driving-licence"]);
    expect(sub.wording).toMatchObject({ title: "Auto Insurance - Policy Wording", version: 2 });

    const pdf = new TextEncoder().encode("%PDF-1.4 test");
    const put = (who: "alice" | "bob" | "admin", file: Uint8Array, query = "?filename=a.pdf", c = "photo-id", type = "application/pdf") =>
      call(who, "PUT", `/rag/claim-submissions/${sub.id}/documents/${c}${query}`, { body: file, type });
    expect(await code(await put("alice", pdf, ""))).toBe("VALIDATION_ERROR"); // query first
    expect(await code(await put("alice", new Uint8Array()))).toBe("EMPTY_FILE");
    expect(await code(await put("alice", new Uint8Array(5 * 1024 * 1024 + 1)))).toBe("FILE_TOO_LARGE");
    expect(await code(await put("alice", new TextEncoder().encode("plain text")))).toBe("UNSUPPORTED_FILE_TYPE"); // by content, not by header
    expect(await code(await put("alice", pdf, "?filename=a.pdf", "no-such-document"))).toBe("NOT_FOUND");
    expect(await code(await put("bob", pdf))).toBe("NOT_FOUND"); // foreign submission: never leak existence
    expect((await put("admin", pdf)).status).toBe(403); // only the owner uploads
    const stored = (await (await put("alice", pdf)).json()) as ClaimSubmission;
    expect(stored.documents[0]).toMatchObject({ requirement_code: "photo-id", content_type: "application/pdf", status: "ACCEPTED", size_bytes: pdf.length });

    const file = await call("admin", "GET", `/rag/claim-submissions/${sub.id}/documents/photo-id/file`);
    expect(file.headers.get("content-type")).toBe("application/pdf");
    expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual(Array.from(pdf));
    expect((await call("bob", "GET", `/rag/claim-submissions/${sub.id}/documents/photo-id/file`)).status).toBe(404);

    // the verdict is for the admin only; a claim linked to the submission closes it and starts the assessment
    expect((await call("alice", "GET", `/rag/claim-assessments/${sub.id}`)).status).toBe(403);
    const claim = await submitClaim(gw, "alice", policy, { submission_id: sub.id });
    expect(await code(await put("alice", pdf))).toBe("SUBMISSION_ALREADY_USED");
    const assessment = (await (await call("admin", "GET", `/rag/claim-assessments/${claim.id}`)).json()) as ClaimAssessment;
    expect(assessment).toMatchObject({ state: "RUNNING", verdict: null, submission_id: sub.id, max_payable_inr: 90_000 });
    expect((await call("alice", "POST", `/claims/${claim.id}/assessment`, { type: "application/json" })).status).toBe(403);
  });
});
