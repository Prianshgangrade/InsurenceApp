import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_BASE_URL,
  ApiClientError,
  getToken,
  http,
  request,
  setToken,
  setUnauthorizedHandler,
  TOKEN_KEY,
} from "../src/api/client.ts";
import { api } from "../src/api/endpoints.ts";
import { displayNumber, formatCountdown, formatDate, formatInr, humanize, parseRupees } from "../src/lib/format.ts";
import { activePolicy } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

afterEach(() => setUnauthorizedHandler(null));

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn((url: string, init: RequestInit) => Promise.resolve(handler(url, init)));
  vi.stubGlobal("fetch", spy);
  return spy;
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("api client", () => {
  it("FE-001: talks only to the gateway base URL and attaches the Bearer token", async () => {
    setToken("jwt-abc");
    const spy = stubFetch(() => json(200, { items: [], page: 1, page_size: 20, total: 0 }));
    await http.get("/policies", { status: "ACTIVE", page: 2, owner_user_id: undefined, empty: "" });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(API_BASE_URL).toBe("http://localhost:8000/api/v1");
    expect(url).toBe("http://localhost:8000/api/v1/policies?status=ACTIVE&page=2");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer jwt-abc");
  });

  it("FE-001: login is sent without a token and with a JSON body", async () => {
    setToken("stale");
    const spy = stubFetch(() => json(200, { access_token: "x", token_type: "Bearer", expires_in: 3600, user: {} }));
    await api.auth.login("a@b.co", "pw");
    const [, init] = spy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ email: "a@b.co", password: "pw" });
  });

  it("FE-001: a file upload is sent as raw bytes (never JSON) and a file download comes back as a Blob, both with the token", async () => {
    setToken("jwt-abc");
    const spy = stubFetch((url) =>
      url.includes("/file") ? new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } }) : json(200, { id: "s1" }),
    );
    const file = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], "my doc.pdf", { type: "application/pdf" });
    await api.rag.uploadClaimDocument("s1", "photo-id", file);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(init.method).toBe("PUT");
    expect(url).toBe("http://localhost:8000/api/v1/rag/claim-submissions/s1/documents/photo-id?filename=my+doc.pdf");
    expect(headers["Content-Type"]).toBe("application/pdf"); // the file's type, not application/json
    expect(headers.Authorization).toBe("Bearer jwt-abc");
    expect(Array.from(new Uint8Array(init.body as ArrayBuffer))).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]); // the bytes, not JSON

    const blob = await api.rag.claimDocumentBlob("s1", "photo-id");
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(3);
    const [, download] = spy.mock.calls[1] as [string, RequestInit];
    expect((download.headers as Record<string, string>).Authorization).toBe("Bearer jwt-abc");
  });

  it("FE-001: a 404 on the assessment means 'none yet', anything else is an error", async () => {
    stubFetch(() => json(404, { error: { code: "NOT_FOUND", message: "Assessment not found." } }));
    expect(await api.rag.claimAssessment("c1")).toBeNull();
    stubFetch(() => json(403, { error: { code: "FORBIDDEN", message: "No." } }));
    await expect(api.rag.claimAssessment("c1")).rejects.toMatchObject({ status: 403 });
  });

  it("FE-001: parses the uniform error body into an ApiClientError with code, message and details", async () => {
    stubFetch(() =>
      json(422, { error: { code: "VALIDATION_ERROR", message: "Request validation failed.", details: [{ field: "bmi", issue: "too high" }] } }),
    );
    const err = await request("POST", "/quotes", { body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ status: 422, code: "VALIDATION_ERROR", message: "Request validation failed.", details: [{ field: "bmi", issue: "too high" }] });
  });

  it("FE-001: a non-envelope or network failure still yields a safe ApiClientError", async () => {
    stubFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(http.get("/policies")).rejects.toMatchObject({ status: 502, code: "UNEXPECTED_RESPONSE" });
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(http.get("/policies")).rejects.toMatchObject({ status: 0, code: "NETWORK_ERROR" });
  });

  it("FE-001: a 401 clears the stored token and redirects to /login; a failed login does not", async () => {
    setToken("expired");
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    stubFetch(() => json(401, { error: { code: "UNAUTHENTICATED", message: "Session expired." } }));
    await expect(http.get("/policies")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(getToken()).toBeNull();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    setToken("keep-me");
    stubFetch(() => json(401, { error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password." } }));
    await expect(api.auth.login("a@b.co", "bad")).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe("keep-me");
  });

  it("FE-001: default 401 handler hard-redirects to /login", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, pathname: "/client", assign });
    stubFetch(() => json(401, { error: { code: "UNAUTHENTICATED", message: "x" } }));
    await expect(http.get("/policies")).rejects.toBeInstanceOf(ApiClientError);
    expect(assign).toHaveBeenCalledWith("/login");
  });
});

describe("formatting", () => {
  it("FE-001: money is whole rupees formatted with Intl en-IN INR and no decimals", () => {
    expect(formatInr(500_000)).toBe("₹5,00,000");
    expect(formatInr(20_250)).toBe("₹20,250");
    expect(formatInr(0)).toBe("₹0");
    expect(formatInr(50_000_000)).toBe("₹5,00,00,000");
    expect(formatInr(-1_500)).toBe("-₹1,500");
    expect(formatInr(null)).toBe("—");
  });

  it("FE-001: rupee input accepts digits, commas and the rupee sign but never decimals", () => {
    expect(parseRupees("5,00,000")).toBe(500_000);
    expect(parseRupees(" ₹ 20250 ")).toBe(20_250);
    expect(parseRupees("1000.50")).toBeNull();
    expect(parseRupees("-5")).toBeNull();
    expect(parseRupees("abc")).toBeNull();
    expect(parseRupees("")).toBeNull();
  });

  it("FE-001: display numbers are PREFIX- plus the first 8 hex of the id, uppercase", () => {
    expect(displayNumber("POL", "3fa85f64-5717-4562-b3fc-2c963f66afa6")).toBe("POL-3FA85F64");
    expect(displayNumber("CLM", "00000000-0000-4000-8000-0000000000a1")).toBe("CLM-00000000");
  });

  it("FE-001: dates, countdowns and enum labels render for people", () => {
    expect(formatDate("2026-12-01")).toBe("1 Dec 2026");
    expect(formatDate(null)).toBe("—");
    expect(formatCountdown(0)).toBeNull();
    expect(formatCountdown(3_723_000)).toBe("01h 02m 03s");
    expect(humanize("UNDER_REVIEW")).toBe("Under review");
  });
});

describe("display numbers in the UI", () => {
  it("FE-001: lists show POL-/INV- numbers and never raw UUIDs", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: "/client/policies" });
    expect(await screen.findByRole("link", { name: policy.policy_number })).toBeInTheDocument();
    expect(policy.policy_number).toMatch(/^POL-[0-9A-F]{8}$/);
    expect(document.body.textContent).not.toContain(policy.id);
    expect(document.body.textContent).not.toContain(policy.invoice_id);
  });
});
