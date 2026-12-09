// One focused test per feature id (GWY-001..021). Downstreams are tiny HTTP servers on ephemeral ports.
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { NotifyClient } from "../src/clients/notifyClient";
import { createHttpNotifyClient } from "../src/clients/notifyClient";
import { ConfigError, loadConfig, type Config } from "../src/config";
import type { EventIn } from "../src/domain/events";
import { signAccessToken } from "../src/domain/jwt";
import { ROUTE_TABLE } from "../src/domain/rbac";
import { createLogger, silentLogger } from "../src/logger";
import { loadUserDirectory } from "../src/repo/userDirectory";

const SECRET = "test-only-jwt-secret-0123456789-abcdef";
const KEY = "test-internal-key";
const SEED = fileURLToPath(new URL("../seed/users.json", import.meta.url));
const users = loadUserDirectory(SEED);
const ALICE = { id: "00000000-0000-4000-8000-0000000000a1", email: "alice@example.com", full_name: "Alice Sharma", role: "CLIENT" as const };
const ADMIN = { id: "00000000-0000-4000-8000-000000000001", email: "admin@insure.local", full_name: "Admin User", role: "ADMIN" as const };
const tok = (u: typeof ALICE | typeof ADMIN) => signAccessToken(u, SECRET, 3600);

interface Rec { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
interface Fake { url: string; port: number; reqs: Rec[]; respond: (r: Rec, res: http.ServerResponse) => void; close: () => Promise<void> }

async function fake(name: string): Promise<Fake> {
  const f = { reqs: [] as Rec[] } as Fake;
  f.respond = (r, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ service: name, url: r.url }));
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const r = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      f.reqs.push(r);
      f.respond(r, res);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  f.port = (server.address() as AddressInfo).port;
  f.url = `http://127.0.0.1:${f.port}`;
  f.close = () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  return f;
}

const svcNames = ["policy", "claims", "underwriting", "billing", "notify"] as const;
let fakes: Record<(typeof svcNames)[number], Fake>;
/** Default Security for every test: answers the ban check with ACTIVE, so the other tests never reach a real :8008. */
let defaultSecurity: Fake;
const standingBody = (status: string) => JSON.stringify({ user_id: ALICE.id, status });
const sendJson = (res: http.ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
};

function config(over: Partial<Config> = {}): Config {
  const base = loadConfig({ JWT_SECRET: SECRET, INTERNAL_API_KEY: KEY });
  const services = { ...Object.fromEntries(svcNames.map((s) => [s, fakes[s].url])), security: defaultSecurity.url } as Config["services"];
  return { ...base, services, ...over };
}
const recorder = () => {
  const events: { e: EventIn; rid: string }[] = [];
  const client: NotifyClient = { emit: async (e, rid) => void events.push({ e, rid }) };
  return { events, client };
};
const app = (over: Partial<Config> = {}, notify: NotifyClient = recorder().client) =>
  createApp({ config: config(over), users, notify, logger: silentLogger });

beforeAll(async () => {
  fakes = Object.fromEntries(await Promise.all(svcNames.map(async (s) => [s, await fake(s)]))) as typeof fakes;
  defaultSecurity = await fake("security");
  defaultSecurity.respond = (_r, res) => sendJson(res, 200, standingBody("ACTIVE"));
});
afterAll(async () => {
  await Promise.all([...Object.values(fakes), defaultSecurity].map((f) => f.close()));
});

describe("gateway", () => {
  it("GWY-001: GET /health is UP without auth; config defaults and fails fast", async () => {
    const r = await request(app()).get("/health");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ service: "gateway", status: "UP", version: "1.0.0", checks: {} });
    expect(r.body.time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const c = loadConfig({ JWT_SECRET: SECRET, INTERNAL_API_KEY: KEY });
    expect(c.services.policy).toBe("http://localhost:8001");
    expect(c.port).toBe(8000);
    expect(c.proxyTimeoutMs).toBe(10_000);
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ JWT_SECRET: SECRET, INTERNAL_API_KEY: KEY, POLICY_SERVICE_URL: "nope" })).toThrow(/POLICY_SERVICE_URL/);
  });

  it("GWY-002: seed directory has the 4 users from 03 §1 with bcrypt hashes", async () => {
    expect(users.size).toBe(4);
    expect(users.list().map((u) => u.email).sort()).toEqual(["admin@insure.local", "alice@example.com", "bob@example.com", "carol@example.com"]);
    expect(users.findById(ADMIN.id)?.role).toBe("ADMIN");
    const alice = users.findByEmail("alice@example.com");
    expect(alice?.password_hash).toMatch(/^\$2[aby]\$10\$/);
    expect(await bcrypt.compare("Client@123", alice!.password_hash)).toBe(true);
    expect(users.list()[0]).not.toHaveProperty("password_hash");
  });

  it("GWY-003: login returns AuthToken with HS256 JWT {sub,role,email,iat,exp}", async () => {
    const r = await request(app()).post("/api/v1/auth/login").send({ email: "alice@example.com", password: "Client@123" });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["access_token", "expires_in", "token_type", "user"]);
    expect(r.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, user: ALICE });
    expect(Object.keys(r.body.user).sort()).toEqual(["email", "full_name", "id", "role"]);
    const decoded = jwt.decode(r.body.access_token, { complete: true }) as jwt.Jwt;
    expect(decoded.header.alg).toBe("HS256");
    const p = decoded.payload as Record<string, number | string>;
    expect(Object.keys(p).sort()).toEqual(["email", "exp", "iat", "role", "sub"]);
    expect(Number(p.exp) - Number(p.iat)).toBe(3600);
    expect(p.sub).toBe(ALICE.id);
  });

  it("GWY-004: bad credentials -> 401 INVALID_CREDENTIALS (same message); bad body -> 422; bad JSON -> 400", async () => {
    const a = app();
    const r1 = await request(a).post("/api/v1/auth/login").send({ email: "nobody@example.com", password: "x" });
    const r2 = await request(a).post("/api/v1/auth/login").send({ email: "alice@example.com", password: "wrong" });
    expect([r1.status, r2.status]).toEqual([401, 401]);
    expect(r1.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(r1.body).toEqual(r2.body);
    const r3 = await request(a).post("/api/v1/auth/login").send({ email: "alice@example.com", password: "Client@123", admin: true });
    expect(r3.status).toBe(422);
    expect(r3.body.error.code).toBe("VALIDATION_ERROR");
    expect(r3.body.error.details.length).toBeGreaterThan(0);
    const r4 = await request(a).post("/api/v1/auth/login").set("Content-Type", "application/json").send('{"email": ');
    expect(r4.status).toBe(400);
    expect(r4.body).toEqual({ error: { code: "BAD_REQUEST", message: expect.any(String) } });
  });

  it("GWY-005: login emits events best-effort; Notify down or slow never changes the response", async () => {
    const rec = recorder();
    await request(app({}, rec.client)).post("/api/v1/auth/login").set("X-Request-Id", "rid-1").send({ email: "alice@example.com", password: "Client@123" });
    await request(app({}, rec.client)).post("/api/v1/auth/login").send({ email: "alice@example.com", password: "nope" });
    expect(rec.events[0]).toMatchObject({ rid: "rid-1", e: { event_type: "AUTH_LOGIN_SUCCEEDED", actor_user_id: ALICE.id, entity_type: "USER", entity_id: ALICE.id } });
    expect(rec.events[1].e).toMatchObject({ event_type: "AUTH_LOGIN_FAILED", actor_role: "ANONYMOUS", actor_user_id: null, entity_id: null, data: { email: "alice@example.com" } });
    expect(JSON.stringify(rec.events)).not.toMatch(/Client@123|nope/);
    // real HTTP client against a Notify that never answers: login still fast and 200
    fakes.notify.respond = () => undefined;
    const client = createHttpNotifyClient({ baseUrl: fakes.notify.url, internalApiKey: KEY, timeoutMs: 2000, logger: silentLogger });
    const t0 = Date.now();
    const r = await request(app({}, client)).post("/api/v1/auth/login").send({ email: "alice@example.com", password: "Client@123" });
    expect(r.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1500);
    await new Promise((ok) => setTimeout(ok, 50));
    expect(fakes.notify.reqs.at(-1)).toMatchObject({ method: "POST", url: "/internal/events", headers: { "x-internal-key": KEY } });
  });

  it("GWY-006: GET /auth/me returns the authenticated User", async () => {
    const a = app();
    expect((await request(a).get("/api/v1/auth/me").auth(tok(ALICE), { type: "bearer" })).body).toEqual(ALICE);
    expect((await request(a).get("/api/v1/auth/me").auth(tok(ADMIN), { type: "bearer" })).body).toEqual(ADMIN);
  });

  it("GWY-007: missing/malformed/tampered/expired/alg=none JWT -> 401 UNAUTHENTICATED", async () => {
    const a = app();
    const now = Math.floor(Date.now() / 1000);
    const good = tok(ALICE);
    const [h, , s] = good.split(".");
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const claims = { sub: ALICE.id, role: "CLIENT", email: ALICE.email };
    const cases = [
      undefined,
      "abc.def.ghi",
      `${h}.${b64({ ...claims, role: "ADMIN", iat: now, exp: now + 3600 })}.${s}`,
      jwt.sign({ ...claims, iat: now - 7200, exp: now - 3600 }, SECRET, { algorithm: "HS256" }),
      `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...claims, iat: now, exp: now + 3600 })}.`,
    ];
    for (const t of cases) {
      const req = request(a).get("/api/v1/auth/me");
      const r = await (t ? req.set("Authorization", `Bearer ${t}`) : req);
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("UNAUTHENTICATED");
    }
    expect((await request(a).get("/api/v1/policies")).status).toBe(401);
  });

  it("GWY-008: spoofed identity headers replaced; X-Request-Id generated/propagated/echoed", async () => {
    const a = app();
    const r = await request(a)
      .get("/api/v1/policies")
      .auth(tok(ALICE), { type: "bearer" })
      .set({ "X-User-Id": ADMIN.id, "X-User-Role": "ADMIN", "X-Internal-Key": "spoof", "X-Request-Id": "req-42" });
    expect(r.status).toBe(200);
    expect(r.headers["x-request-id"]).toBe("req-42");
    const seen = fakes.policy.reqs.at(-1)!.headers;
    expect(seen).toMatchObject({ "x-user-id": ALICE.id, "x-user-role": "CLIENT", "x-internal-key": KEY, "x-request-id": "req-42" });
    expect(seen.authorization).toBeUndefined();
    const r2 = await request(a).get("/api/v1/policies").auth(tok(ALICE), { type: "bearer" });
    expect(r2.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(fakes.policy.reqs.at(-1)!.headers["x-request-id"]).toBe(r2.headers["x-request-id"]);
  });

  it("GWY-009: any path containing /internal -> 404 before auth, every method", async () => {
    const a = app();
    const before = fakes.notify.reqs.length;
    for (const m of ["get", "post", "put", "patch", "delete"] as const) {
      for (const p of ["/api/v1/internal/events", "/api/v1/policies/internal/x", "/internal/events"]) {
        const r = await request(a)[m](p);
        expect(r.status).toBe(404);
        expect(r.body.error.code).toBe("NOT_FOUND");
      }
    }
    expect((await request(a).get("/api/v1/internal/x").auth(tok(ADMIN), { type: "bearer" })).status).toBe(404);
    expect(fakes.notify.reqs.length).toBe(before);
  });

  it("GWY-010: routing table, /api/v1 stripped, body and status relayed untouched", async () => {
    const a = app();
    const expected: [string, keyof typeof fakes][] = [
      ["/quotes", "policy"], ["/policies", "policy"], ["/claims", "claims"], ["/underwriting/assessments", "underwriting"],
      ["/billing/invoices", "billing"], ["/notifications", "notify"], ["/audit/events", "notify"],
    ];
    fakes.notify.respond = (r, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ service: "notify", url: r.url })); };
    for (const [path, svc] of expected) {
      const r = await request(a).get(`/api/v1${path}?page=2`).auth(tok(ADMIN), { type: "bearer" });
      expect(r.body).toEqual({ service: svc, url: `${path}?page=2` });
    }
    const raw = '{ "quote_id" :   "abc" }';
    fakes.policy.respond = (_r, res) => { res.writeHead(409, { "Content-Type": "application/json" }); res.end('{"error":{"code":"QUOTE_ALREADY_USED","message":"used"}}'); };
    const r = await request(a).post("/api/v1/policies").auth(tok(ALICE), { type: "bearer" }).set("Content-Type", "application/json").send(raw);
    expect(fakes.policy.reqs.at(-1)!.body.toString()).toBe(raw);
    expect(r.status).toBe(409);
    expect(r.text).toBe('{"error":{"code":"QUOTE_ALREADY_USED","message":"used"}}');
  });

  it("GWY-011: role guard is table-driven from 04 §5 (403 FORBIDDEN where disallowed)", async () => {
    // Independent copy of the 04 §5 matrix: [method, path, CLIENT allowed, ADMIN allowed]
    const matrix: [string, string, boolean, boolean][] = [
      ["POST", "/quotes", true, false], ["GET", "/quotes", true, true], ["GET", "/quotes/x", true, true],
      ["POST", "/policies", true, false], ["GET", "/policies", true, true], ["GET", "/policies/stats", false, true],
      ["GET", "/policies/x", true, true], ["POST", "/policies/x/cancel", true, true],
      ["GET", "/underwriting/assessments", false, true], ["GET", "/underwriting/assessments/x", false, true],
      ["POST", "/claims", true, false], ["GET", "/claims", true, true], ["GET", "/claims/stats", false, true],
      ["GET", "/claims/x", true, true], ["POST", "/claims/x/review", false, true], ["POST", "/claims/x/approve", false, true],
      ["POST", "/claims/x/reject", false, true], ["POST", "/claims/x/assessment", false, true], ["GET", "/billing/invoices", true, true], ["GET", "/billing/invoices/x", true, true],
      ["POST", "/billing/invoices/x/pay", true, false], ["GET", "/billing/payouts", true, true], ["GET", "/billing/payouts/x", true, true],
      ["POST", "/billing/payouts/x/disburse", false, true], ["GET", "/billing/ledger", false, true], ["GET", "/billing/summary", false, true],
      ["GET", "/notifications", true, true], ["POST", "/notifications/read-all", true, true], ["POST", "/notifications/x/read", true, true],
      ["GET", "/audit/events", false, true], ["GET", "/audit/events/x", false, true],
      ["GET", "/auth/me", true, true], ["GET", "/system/health", false, true],
      ["POST", "/plans/recommend", true, true], ["GET", "/plans", true, true], ["GET", "/plans/x", true, true],
      ["POST", "/plans", false, true], ["PUT", "/plans/x", false, true], ["POST", "/plans/x/archive", false, true],
      ["POST", "/plans/x/restore", false, true],
    ];
    // rag / profile / security / agents routes are covered by GWY-015 / GWY-017 / GWY-019 / GWY-021 (this matrix proxies to the five original fakes only)
    expect(ROUTE_TABLE.filter((r) => !["rag", "profile", "security", "agents"].includes(r.target)).length).toBe(matrix.length + 1); // + public POST /auth/login
    for (const s of svcNames) fakes[s].respond = (_r, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); };
    const a = app({ healthTimeoutMs: 500 });
    for (const [method, path, client, admin] of matrix) {
      for (const [user, allowed] of [[ALICE, client], [ADMIN, admin]] as const) {
        const r = await request(a)[method === "GET" ? "get" : method === "PUT" ? "put" : "post"](`/api/v1${path}`).auth(tok(user), { type: "bearer" });
        if (allowed) expect(r.status, `${user.role} ${method} ${path}`).toBe(200);
        else expect([r.status, r.body.error?.code], `${user.role} ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
      }
    }
  });

  it("GWY-012: upstream down/5xx -> 502, timeout -> 504, unknown path -> 404 uniform", async () => {
    const down = await fake("down");
    await down.close();
    let r = await request(app({ services: { ...config().services, claims: down.url } })).get("/api/v1/claims").auth(tok(ADMIN), { type: "bearer" });
    expect([r.status, r.body]).toEqual([502, { error: { code: "UPSTREAM_UNAVAILABLE", message: expect.any(String) } }]);
    fakes.claims.respond = (_r, res) => { res.writeHead(500); res.end("boom"); };
    r = await request(app()).get("/api/v1/claims").auth(tok(ADMIN), { type: "bearer" });
    expect([r.status, r.body.error.code]).toEqual([502, "UPSTREAM_UNAVAILABLE"]);
    fakes.claims.respond = () => undefined;
    r = await request(app({ proxyTimeoutMs: 300 })).get("/api/v1/claims").auth(tok(ADMIN), { type: "bearer" });
    expect([r.status, r.body.error.code]).toEqual([504, "UPSTREAM_TIMEOUT"]);
    r = await request(app()).get("/api/v1/definitely-not-a-route").auth(tok(ALICE), { type: "bearer" });
    expect([r.status, r.body]).toEqual([404, { error: { code: "NOT_FOUND", message: expect.any(String) } }]);
  });

  it("GWY-013: /system/health aggregates six services with latency; DEGRADED when one is down; CLIENT 403", async () => {
    for (const s of svcNames) fakes[s].respond = (_r, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"status":"UP"}'); };
    const a = app({ healthTimeoutMs: 300 });
    let r = await request(a).get("/api/v1/system/health").auth(tok(ADMIN), { type: "bearer" });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("UP");
    expect(r.body.services.map((s: { name: string }) => s.name)).toEqual(["gateway", ...svcNames]);
    expect(r.body.services[1]).toEqual({ name: "policy", port: fakes.policy.port, status: "UP", latency_ms: expect.any(Number) });
    fakes.billing.respond = () => undefined; // slow -> DOWN after timeout
    r = await request(a).get("/api/v1/system/health").auth(tok(ADMIN), { type: "bearer" });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("DEGRADED");
    expect(r.body.services.find((s: { name: string }) => s.name === "billing").status).toBe("DOWN");
    r = await request(a).get("/api/v1/system/health").auth(tok(ALICE), { type: "bearer" });
    expect([r.status, r.body.error.code]).toEqual([403, "FORBIDDEN"]);
  });

  it("GWY-015: /rag routes are proxied with the role guard (query CLIENT+ADMIN, documents ADMIN only)", async () => {
    const rag = await fake("rag");
    try {
      const a = createApp({ config: config({ services: { ...config().services, rag: rag.url } }), users, notify: recorder().client, logger: silentLogger });
      const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
      let r = await request(a).post("/api/v1/rag/query").set(as(ALICE)).send({ question: "how many days to report?" });
      expect(r.status).toBe(200);
      const seen = rag.reqs.at(-1)!;
      expect(seen.url).toBe("/rag/query");
      expect([seen.headers["x-user-id"], seen.headers["x-user-role"], seen.headers["x-internal-key"]]).toEqual([ALICE.id, "CLIENT", KEY]);
      expect((await request(a).post("/api/v1/rag/query").set(as(ADMIN)).send({ question: "anything" })).status).toBe(200);
      r = await request(a).get("/api/v1/rag/documents?page=2").set(as(ADMIN));
      expect([r.status, rag.reqs.at(-1)!.url]).toEqual([200, "/rag/documents?page=2"]);
      expect((await request(a).post("/api/v1/rag/documents").set(as(ADMIN)).send({})).status).toBe(200);
      for (const call of [request(a).get("/api/v1/rag/documents"), request(a).post("/api/v1/rag/documents").send({})]) {
        const denied = await call.set(as(ALICE)).set("X-User-Role", "ADMIN"); // a spoofed role header is stripped
        expect([denied.status, denied.body.error.code]).toEqual([403, "FORBIDDEN"]);
      }
      expect((await request(a).post("/api/v1/rag/query").send({ question: "x y z" })).status).toBe(401);
      expect((await request(a).get("/api/v1/rag/internal/documents").set(as(ADMIN))).status).toBe(404);
      const down = createApp({ config: config({ services: { ...config().services, rag: "http://127.0.0.1:1" } }), users, notify: recorder().client, logger: silentLogger });
      r = await request(down).post("/api/v1/rag/query").set(as(ALICE)).send({ question: "how many days?" });
      expect([r.status, r.body.error.code]).toEqual([502, "UPSTREAM_UNAVAILABLE"]);
    } finally {
      await rag.close();
    }
  });

  it("GWY-016: /plans routes reach the policy service with PUT proxied and CORS allowing PUT", async () => {
    const a = app();
    fakes.policy.respond = (r, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ service: "policy", url: r.url, method: r.method })); };
    const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
    let r = await request(a).put("/api/v1/plans/abc").set(as(ADMIN)).send({ name: "x" });
    expect(r.body).toEqual({ service: "policy", url: "/plans/abc", method: "PUT" });
    r = await request(a).post("/api/v1/plans/recommend").set(as(ALICE)).send({});
    expect([r.status, r.body.url]).toEqual([200, "/plans/recommend"]); // static route is not shadowed by {id}
    r = await request(a).get("/api/v1/plans?q=family&page=2").set(as(ALICE));
    expect(r.body.url).toBe("/plans?q=family&page=2");
    for (const call of [request(a).put("/api/v1/plans/abc"), request(a).post("/api/v1/plans"), request(a).post("/api/v1/plans/abc/archive")]) {
      const denied = await call.set(as(ALICE)).send({});
      expect([denied.status, denied.body.error.code]).toEqual([403, "FORBIDDEN"]);
    }
    const pre = await request(a).options("/api/v1/plans/abc").set({ Origin: "http://localhost:5173", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type" });
    expect([pre.status, pre.headers["access-control-allow-methods"]]).toEqual([204, expect.stringContaining("PUT")]);
  });

  it("GWY-017: /profile routes go to the profile service: own details CLIENT only, customer lookup ADMIN only, 502 when down", async () => {
    const prof = await fake("profile");
    try {
      const mk = (services: Config["services"]) => createApp({ config: config({ services }), users, notify: recorder().client, logger: silentLogger });
      const a = mk({ ...config().services, profile: prof.url });
      const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
      for (const [method, path] of [["get", "/profile"], ["put", "/profile"], ["post", "/profile/reveal"], ["get", "/profile/search?q=ban"]] as const) {
        const ok = await request(a)[method](`/api/v1${path}`).set(as(ALICE)).send({});
        expect(ok.status, `${method} ${path}`).toBe(200);
        expect(prof.reqs.at(-1)!.url).toBe(path);
        expect([prof.reqs.at(-1)!.headers["x-user-id"], prof.reqs.at(-1)!.headers["x-user-role"], prof.reqs.at(-1)!.headers["x-internal-key"]]).toEqual([ALICE.id, "CLIENT", KEY]);
        const denied = await request(a)[method](`/api/v1${path}`).set(as(ADMIN)).send({}); // admins use the masked lookup instead
        expect([denied.status, denied.body.error.code], `admin ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
      }
      expect((await request(a).get("/api/v1/profile/customers?email=a@b.co").set(as(ADMIN))).status).toBe(200);
      expect((await request(a).get("/api/v1/profile/customers?email=a@b.co").set(as(ALICE))).status).toBe(403);
      expect((await request(a).get("/api/v1/profile").set("X-User-Role", "ADMIN")).status).toBe(401);
      const down = mk({ ...config().services, profile: "http://127.0.0.1:1" });
      const r = await request(down).get("/api/v1/profile").set(as(ALICE));
      expect([r.status, r.body.error.code]).toEqual([502, "UPSTREAM_UNAVAILABLE"]);
    } finally {
      await prof.close();
    }
  });

  it("GWY-018: claim-document routes: role matrix, slug paths, binary PUT up and file GET down relayed untouched, CORS, no query logged", async () => {
    const rag = await fake("rag");
    try {
      const logged: string[] = [];
      const a = createApp({
        config: config({ services: { ...config().services, rag: rag.url } }),
        users,
        notify: recorder().client,
        logger: createLogger("debug", (l) => logged.push(l)),
      });
      const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
      const SUB = "11111111-1111-4111-8111-111111111111";
      const CLAIM = "22222222-2222-4222-8222-222222222222";
      const doc = `/rag/claim-submissions/${SUB}/documents/repair-estimate-2`;

      // Role matrix (02 §8.1 / 04 §5): [method, path, CLIENT allowed, ADMIN allowed]
      const matrix: [string, string, boolean, boolean][] = [
        ["POST", "/rag/claim-submissions", true, false],
        ["GET", `/rag/claim-submissions/${SUB}`, true, true],
        ["PUT", `${doc}?filename=a.pdf`, true, false],
        ["GET", `${doc}/file`, true, true],
        ["GET", `/rag/claim-assessments/${CLAIM}`, false, true],
      ];
      const verb = { GET: "get", POST: "post", PUT: "put" } as const;
      for (const [method, path, client, admin] of matrix) {
        for (const [user, allowed] of [[ALICE, client], [ADMIN, admin]] as const) {
          const r = await request(a)[verb[method as keyof typeof verb]](`/api/v1${path}`).set(as(user)).send(method === "GET" ? undefined : {});
          if (allowed) {
            expect(r.status, `${user.role} ${method} ${path}`).toBe(200);
            expect(rag.reqs.at(-1)!.url).toBe(path); // path + query relayed, /api/v1 stripped
          } else {
            expect([r.status, r.body.error?.code], `${user.role} ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
          }
        }
      }
      expect((await request(a).get(`/api/v1/rag/claim-assessments/${CLAIM}`)).status).toBe(401);

      // Not in the table -> 404: other methods, an empty slug segment, anything containing /internal (before auth)
      for (const call of [
        request(a).put(`/api/v1${doc}/file`).set(as(ALICE)),
        request(a).delete(`/api/v1${doc}`).set(as(ALICE)),
        request(a).put(`/api/v1/rag/claim-submissions/${SUB}/documents/`).set(as(ALICE)),
        request(a).post("/api/v1/rag/internal/claim-assessments").set(as(ADMIN)),
        request(a).post("/api/v1/internal/claim-assessments"),
      ]) {
        const r = await call.send({});
        expect([r.status, r.body.error.code]).toEqual([404, "NOT_FOUND"]);
      }

      // Binary upload: a few hundred KB, not valid UTF-8, arrives byte for byte with its Content-Type
      const pdf = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]), randomBytes(300 * 1024)]);
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(pdf)).toThrow();
      const up = await request(a).put(`/api/v1${doc}?filename=estimate.pdf`).set(as(ALICE)).set("Content-Type", "application/pdf").send(pdf);
      expect(up.status).toBe(200);
      const seen = rag.reqs.at(-1)!;
      expect([seen.method, seen.url]).toEqual(["PUT", `${doc}?filename=estimate.pdf`]);
      expect(seen.headers["content-type"]).toBe("application/pdf");
      expect(seen.body.length).toBe(pdf.length);
      expect(seen.body.equals(pdf)).toBe(true);
      expect([seen.headers["x-user-id"], seen.headers["x-user-role"], seen.headers["x-internal-key"]]).toEqual([ALICE.id, "CLIENT", KEY]);

      // File download: bytes + Content-Type + Content-Disposition relayed unchanged
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]), randomBytes(200 * 1024)]);
      rag.respond = (_r, res) => {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Disposition": 'inline; filename="damage.png"', "Content-Length": String(png.length) });
        res.end(png);
      };
      const down = await request(a).get(`/api/v1${doc}/file`).set(as(ADMIN)).responseType("blob"); // body = Buffer
      expect(down.status).toBe(200);
      expect(down.headers["content-type"]).toBe("image/png");
      expect(down.headers["content-disposition"]).toBe('inline; filename="damage.png"');
      expect((down.body as Buffer).equals(png)).toBe(true);

      // CORS: preflight for the upload with Authorization + Content-Type, for a PDF and a PNG body alike
      for (const type of ["application/pdf", "image/png"]) {
        const pre = await request(a).options(`/api/v1${doc}`).set({
          Origin: "http://localhost:5173",
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "authorization,content-type",
          "X-Test-Body-Type": type,
        });
        expect(pre.status).toBe(204);
        expect(pre.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
        expect(pre.headers["access-control-allow-methods"]).toContain("PUT");
        expect(pre.headers["access-control-allow-headers"]).toMatch(/Authorization.*Content-Type|Content-Type.*Authorization/);
      }

      // Logs carry paths only: the upload's ?filename= never appears
      expect(logged.some((l) => l.includes("claim-submissions"))).toBe(true);
      expect(logged.join("\n")).not.toMatch(/filename|estimate\.pdf/);
    } finally {
      await rag.close();
    }
  });

  it("GWY-019: /security routes go to the security service: ADMIN only, query and body intact, /internal stays 404, 502 when down", async () => {
    const sec = await fake("security");
    try {
      const mk = (security: string) =>
        createApp({ config: config({ services: { ...config().services, security } }), users, notify: recorder().client, logger: silentLogger });
      const a = mk(sec.url);
      const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
      const UID = "33333333-3333-4333-8333-333333333333";
      const INC = "44444444-4444-4444-8444-444444444444";
      const verb = { GET: "get", POST: "post" } as const;
      const matrix: [keyof typeof verb, string][] = [
        ["GET", "/security/incidents?status=OPEN&source=CLAIM_DOCUMENT&page=2"],
        ["POST", `/security/incidents/${INC}/dismiss`],
        ["GET", "/security/users?status=BANNED&page_size=5"],
        ["GET", `/security/users/${UID}`],
        ["POST", `/security/users/${UID}/ban`],
        ["POST", `/security/users/${UID}/unban`],
      ];
      expect(ROUTE_TABLE.filter((r) => r.target === "security")).toHaveLength(matrix.length);
      const reason = { reason: "Tried to override the assistant's rules 3 times" };

      for (const [method, path] of matrix) {
        const sent = request(a)[verb[method]](`/api/v1${path}`).set(as(ADMIN));
        const admin = await (method === "POST" ? sent.send(reason) : sent);
        expect([admin.status, method, path]).toEqual([200, method, path]);
        const seen = sec.reqs.at(-1)!;
        expect([seen.method, seen.url]).toEqual([method, path]); // /api/v1 stripped, query intact
        expect([seen.headers["x-user-id"], seen.headers["x-user-role"], seen.headers["x-internal-key"]]).toEqual([ADMIN.id, "ADMIN", KEY]);
        if (method === "POST") expect(JSON.parse(seen.body.toString("utf8"))).toEqual(reason); // body intact

        const seenBefore = sec.reqs.length;
        const client = await request(a)[verb[method]](`/api/v1${path}`).set(as(ALICE)).send(method === "POST" ? reason : undefined);
        expect([client.status, client.body.error.code]).toEqual([403, "FORBIDDEN"]);
        const anon = await request(a)[verb[method]](`/api/v1${path}`).send(method === "POST" ? reason : undefined);
        expect([anon.status, anon.body.error.code]).toEqual([401, "UNAUTHENTICATED"]);
        expect(sec.reqs).toHaveLength(seenBefore); // refused before any upstream call
      }
      expect(sec.reqs.some((r) => r.url.startsWith("/internal"))).toBe(false); // an ADMIN is never ban-checked

      // not in the table (404) or containing /internal (404 before auth)
      const before = sec.reqs.length;
      for (const call of [
        request(a).delete(`/api/v1/security/users/${UID}`).set(as(ADMIN)),
        request(a).get(`/api/v1/security/incidents/${INC}/dismiss`).set(as(ADMIN)),
        request(a).post(`/api/v1/security/users/${UID}/ban/extra`).set(as(ADMIN)),
        request(a).get(`/api/v1/security/internal/users/${UID}/standing`).set(as(ADMIN)),
        request(a).get(`/api/v1/internal/users/${UID}/standing`),
        request(a).post("/api/v1/internal/incidents"),
      ]) {
        const r = await call.send({});
        expect([r.status, r.body.error.code]).toEqual([404, "NOT_FOUND"]);
      }
      expect(sec.reqs).toHaveLength(before);

      // security down -> 502 UPSTREAM_UNAVAILABLE
      const down = await request(mk("http://127.0.0.1:1")).get("/api/v1/security/incidents").set(as(ADMIN));
      expect([down.status, down.body.error.code]).toEqual([502, "UPSTREAM_UNAVAILABLE"]);
    } finally {
      await sec.close();
    }
  });

  it("GWY-020: ban check (call M): a banned CLIENT gets 403 on the four AI routes; ADMIN and every other route are never checked; Security trouble fails open", async () => {
    const sec = await fake("security");
    const rag = await fake("rag");
    try {
      const logged: string[] = [];
      let status = "BANNED";
      sec.respond = (_r, res) => sendJson(res, 200, standingBody(status));
      const mk = (over: Partial<Config> = {}, security = sec.url) =>
        createApp({
          config: config({ services: { ...config().services, rag: rag.url, security }, ...over }),
          users,
          notify: recorder().client,
          logger: createLogger("debug", (l) => logged.push(l)),
        });
      const a = mk();
      const as = (u: typeof ALICE | typeof ADMIN) => ({ Authorization: `Bearer ${tok(u)}` });
      fakes.claims.respond = (_r, res) => sendJson(res, 200, "{}");
      const SUB = "11111111-1111-4111-8111-111111111111";
      const doc = `/rag/claim-submissions/${SUB}/documents/repair-estimate`;
      const BANNED_MESSAGE = "Your access to the assistant and to filing claims has been suspended. Please contact support.";
      const pdf = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x80]), randomBytes(100 * 1024)]);
      // the four covered routes: [method, path, upstream that would receive it]
      const covered = [
        ["post", "/rag/query", rag],
        ["post", "/rag/claim-submissions", rag],
        ["put", `${doc}?filename=a.pdf`, rag],
        ["post", "/claims", fakes.claims],
      ] as const;
      const fire = (app: ReturnType<typeof mk>, m: "post" | "put", path: string, user: typeof ALICE | typeof ADMIN, rid?: string) => {
        const req = request(app)[m](`/api/v1${path}`).set(as(user));
        if (rid) req.set("X-Request-Id", rid);
        return m === "put" ? req.set("Content-Type", "application/pdf").send(pdf) : req.send({ question: "how many days?" });
      };

      // 1. banned CLIENT: 403 FORBIDDEN on each of the four routes, nothing reaches the upstream; the check is made every time
      for (const [m, path, upstream] of covered) {
        const seenBefore = upstream.reqs.length;
        const r = await fire(a, m, path, ALICE, "req-ban-check-1");
        expect([r.status, r.body.error.code, r.body.error.message], `${m} ${path}`).toEqual([403, "FORBIDDEN", BANNED_MESSAGE]);
        expect(r.headers["x-request-id"]).toBe("req-ban-check-1");
        expect(upstream.reqs).toHaveLength(seenBefore);
      }
      expect(sec.reqs).toHaveLength(4); // no caching: one standing call per request
      const call = sec.reqs[0];
      expect([call.method, call.url]).toEqual(["GET", `/internal/users/${ALICE.id}/standing`]);
      expect([call.headers["x-internal-key"], call.headers["x-request-id"]]).toEqual([KEY, "req-ban-check-1"]);
      expect([call.headers["x-user-id"], call.headers["x-user-role"], call.headers.authorization]).toEqual([undefined, undefined, undefined]);

      // 2. ACTIVE CLIENT: passes, and the binary upload arrives byte for byte
      status = "ACTIVE";
      for (const [m, path, upstream] of covered) {
        const r = await fire(a, m, path, ALICE);
        expect([r.status, m, path]).toEqual([200, m, path]);
        const seen = upstream.reqs.at(-1)!;
        expect([seen.method, seen.url]).toEqual([m.toUpperCase(), path]);
        if (m === "put") expect(seen.body.equals(pdf)).toBe(true);
      }

      // 3. ADMIN is never checked, even when Security says everybody is banned
      status = "BANNED";
      const before = sec.reqs.length;
      const admin = await fire(a, "post", "/rag/query", ADMIN);
      expect(admin.status).toBe(200);
      const adminOnClientRoute = await fire(a, "post", "/rag/claim-submissions", ADMIN);
      expect([adminOnClientRoute.status, adminOnClientRoute.body.error.message]).toEqual([403, "You do not have permission to perform this action"]);
      expect(sec.reqs).toHaveLength(before);

      // 4. a banned CLIENT keeps everything else: those routes are never checked (the fake saw no standing call)
      const others = [
        request(a).get("/api/v1/policies").set(as(ALICE)),
        request(a).get("/api/v1/claims").set(as(ALICE)),
        request(a).get("/api/v1/notifications").set(as(ALICE)),
        request(a).get(`/api/v1/rag/claim-submissions/${SUB}`).set(as(ALICE)),
        request(a).get(`/api/v1${doc}/file`).set(as(ALICE)),
        request(a).post("/api/v1/claims/22222222-2222-4222-8222-222222222222/review").set(as(ALICE)).send({}), // role guard 403
      ];
      const results = await Promise.all(others);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 403]);
      expect(results[5].body.error.message).toBe("You do not have permission to perform this action");
      expect(sec.reqs).toHaveLength(before);

      // 5. fail-open: whatever goes wrong with Security, the request goes on and the problem is logged
      const failures: [string, () => ReturnType<typeof mk>][] = [
        ["5xx", () => { sec.respond = (_r, res) => sendJson(res, 500, "{}"); return mk(); }],
        ["unexpected status", () => { sec.respond = (_r, res) => sendJson(res, 404, "{}"); return mk(); }],
        ["not JSON", () => { sec.respond = (_r, res) => sendJson(res, 200, "<html>nope</html>"); return mk(); }],
        ["unknown status value", () => { sec.respond = (_r, res) => sendJson(res, 200, standingBody("WEIRD")); return mk(); }],
        ["slow", () => { sec.respond = (_r, res) => void setTimeout(() => sendJson(res, 200, standingBody("BANNED")), 700); return mk({ securityTimeoutMs: 100 }); }],
        ["down", () => mk({}, "http://127.0.0.1:1")],
      ];
      for (const [name, build] of failures) {
        logged.length = 0;
        const app = build();
        const ragBefore = rag.reqs.length;
        const r = await fire(app, "post", "/rag/query", ALICE, `req-${name.replace(/\W/g, "-")}`);
        expect([name, r.status]).toEqual([name, 200]);
        expect(rag.reqs).toHaveLength(ragBefore + 1);
        const warn = logged.filter((l) => l.includes("ban check skipped"));
        expect(warn.length, name).toBeGreaterThan(0);
        expect(warn.every((l) => l.includes(`req-${name.replace(/\W/g, "-")}`) && !l.includes(ALICE.id)), name).toBe(true);
      }
    } finally {
      await Promise.all([sec.close(), rag.close()]);
    }
  });

  it("GWY-021: /agents routes go to the agents service: CLIENT-only agent + updates, ADMIN-only outbox, ban check on messages, 30 s timeout, 502 when down", async () => {
    const agents = await fake("agents");
    const sec = await fake("security");
    try {
      let status = "ACTIVE";
      sec.respond = (_r, res) => sendJson(res, 200, standingBody(status));
      const mk = (over: Partial<Config> = {}, agentsUrl = agents.url) =>
        createApp({ config: config({ services: { ...config().services, agents: agentsUrl, security: sec.url }, ...over }), users, notify: recorder().client, logger: silentLogger });
      const a = mk();
      expect(loadConfig({ JWT_SECRET: SECRET, INTERNAL_API_KEY: KEY }).services.agents).toBe("http://localhost:8009");
      expect(loadConfig({ JWT_SECRET: SECRET, INTERNAL_API_KEY: KEY }).agentsProxyTimeoutMs).toBe(30_000);
      const ID = "33333333-3333-4333-8333-333333333333";
      const matrix: [string, string, boolean, boolean][] = [
        ["POST", "/agents/assistant/messages", true, false],
        ["GET", "/agents/assistant/conversations", true, false],
        ["GET", `/agents/assistant/conversations/${ID}`, true, false],
        ["GET", "/agents/updates?unread=true&page=2", true, false],
        ["POST", "/agents/updates/read-all", true, false],
        ["POST", `/agents/updates/${ID}/read`, true, false],
        ["GET", "/agents/preferences", true, false],
        ["PUT", "/agents/preferences", true, false],
        ["GET", `/agents/outbox?recipient_user_id=${ALICE.id}`, false, true],
      ];
      for (const [method, path, client, admin] of matrix) {
        for (const [user, allowed] of [[ALICE, client], [ADMIN, admin]] as const) {
          const before = agents.reqs.length;
          const m = method === "GET" ? "get" : method === "PUT" ? "put" : "post";
          const r = await request(a)[m](`/api/v1${path}`).auth(tok(user), { type: "bearer" }).send(method === "GET" ? undefined : { message: "hi" });
          if (allowed) {
            expect(r.status, `${user.role} ${method} ${path}`).toBe(200);
            const seen = agents.reqs.at(-1)!;
            expect([seen.method, seen.url]).toEqual([method, path]);
            expect([seen.headers["x-user-id"], seen.headers["x-user-role"], seen.headers["x-internal-key"]]).toEqual([user.id, user.role, KEY]);
          } else {
            expect([r.status, r.body.error.code], `${user.role} ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
            expect(agents.reqs).toHaveLength(before);
          }
        }
      }
      // ban check: only on the message route
      status = "BANNED";
      const secBefore = sec.reqs.length;
      const banned = await request(a).post("/api/v1/agents/assistant/messages").auth(tok(ALICE), { type: "bearer" }).send({ message: "hi" });
      expect([banned.status, banned.body.error.code]).toEqual([403, "FORBIDDEN"]);
      const updates = await request(a).get("/api/v1/agents/updates").auth(tok(ALICE), { type: "bearer" });
      expect(updates.status).toBe(200);
      expect(sec.reqs).toHaveLength(secBefore + 1);
      // the agents timeout is its own (a 10 s proxy timeout does not apply)
      agents.respond = (_r, res) => void setTimeout(() => sendJson(res, 200, "{}"), 400);
      const slowOk = await request(mk({ proxyTimeoutMs: 100, agentsProxyTimeoutMs: 2_000 })).get("/api/v1/agents/updates").auth(tok(ALICE), { type: "bearer" });
      expect(slowOk.status).toBe(200);
      const slowFail = await request(mk({ proxyTimeoutMs: 2_000, agentsProxyTimeoutMs: 100 })).get("/api/v1/agents/updates").auth(tok(ALICE), { type: "bearer" });
      expect([slowFail.status, slowFail.body.error.code]).toEqual([504, "UPSTREAM_TIMEOUT"]);
      const down = await request(mk({}, "http://127.0.0.1:1")).get("/api/v1/agents/updates").auth(tok(ALICE), { type: "bearer" });
      expect([down.status, down.body.error.code]).toEqual([502, "UPSTREAM_UNAVAILABLE"]);
    } finally {
      await Promise.all([agents.close(), sec.close()]);
    }
  });

  it("GWY-022: the later agents: CLIENT claim helper + plan advisor (ban-checked), ADMIN fraud / copilot / analyst", async () => {
    const agents = await fake("agents");
    const sec = await fake("security");
    try {
      let status = "ACTIVE";
      sec.respond = (_r, res) => sendJson(res, 200, standingBody(status));
      const a = createApp({ config: config({ services: { ...config().services, agents: agents.url, security: sec.url } }), users, notify: recorder().client, logger: silentLogger });
      const ID = "33333333-3333-4333-8333-333333333333";
      const matrix: [string, string, boolean, boolean][] = [
        ["POST", "/agents/claim-helper/drafts", true, false],
        ["POST", "/agents/plan-advisor/advice", true, false],
        ["GET", "/agents/fraud/reports?level=HIGH", false, true],
        ["GET", `/agents/fraud/reports/${ID}`, false, true],
        ["POST", `/agents/fraud/reports/${ID}/scan`, false, true],
        ["GET", "/agents/copilot", false, true],
        ["POST", "/agents/copilot/run", false, true],
        ["GET", "/agents/copilot/decisions?decision=AUTO_APPROVED", false, true],
        ["GET", "/agents/security-analyst/suggestions", false, true],
      ];
      for (const [method, path, client, admin] of matrix) {
        for (const [user, allowed] of [[ALICE, client], [ADMIN, admin]] as const) {
          const before = agents.reqs.length;
          const r = await request(a)[method === "GET" ? "get" : "post"](`/api/v1${path}`).auth(tok(user), { type: "bearer" }).send(method === "GET" ? undefined : { message: "hello there" });
          if (allowed) {
            expect(r.status, `${user.role} ${method} ${path}`).toBe(200);
            const seen = agents.reqs.at(-1)!;
            expect([seen.method, seen.url, seen.headers["x-user-id"], seen.headers["x-user-role"]]).toEqual([method, path, user.id, user.role]);
          } else {
            expect([r.status, r.body.error.code], `${user.role} ${method} ${path}`).toEqual([403, "FORBIDDEN"]);
            expect(agents.reqs).toHaveLength(before);
          }
        }
      }
      status = "BANNED";
      for (const path of ["/agents/claim-helper/drafts", "/agents/plan-advisor/advice"]) {
        const r = await request(a).post(`/api/v1${path}`).auth(tok(ALICE), { type: "bearer" }).send({ message: "hello there" });
        expect([r.status, r.body.error.code], path).toEqual([403, "FORBIDDEN"]);
      }
      const adminRun = await request(a).post("/api/v1/agents/copilot/run").auth(tok(ADMIN), { type: "bearer" }).send({});
      expect(adminRun.status).toBe(200); // ADMINs are never ban-checked
    } finally {
      await Promise.all([agents.close(), sec.close()]);
    }
  });

  it("GWY-014: CORS only for http://localhost:5173 (incl. preflight with Authorization)", async () => {
    const a = app();
    const pre = (origin: string) =>
      request(a).options("/api/v1/policies").set({ Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization,content-type" });
    const ok = await pre("http://localhost:5173");
    expect(ok.status).toBe(204);
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(ok.headers["access-control-allow-headers"]).toMatch(/Authorization/);
    const evil = await pre("http://evil.example");
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
    const g = await request(a).get("/health").set("Origin", "http://localhost:5173");
    expect(g.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });
});
