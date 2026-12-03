// In-memory reference implementation of the gateway contract (context/02) used by the tests and by the browser
// smoke run (`npm run mock:gateway`). It is NOT the real gateway: it implements the same routes, role guards,
// ownership rules, error envelope, check order and the business rules of context/04 so that the SPA can be
// exercised end-to-end without the six backend services. Keep it dependency-free (runs under plain node too).
import type {
  Assessment,
  AuditEvent,
  Claim,
  ClaimStatus,
  EntityType,
  Invoice,
  LedgerEntry,
  Notification,
  Payment,
  Payout,
  Plan,
  PlanInput,
  Policy,
  ProductType,
  Profile,
  ProfileInput,
  Quote,
  QuoteInput,
  RagAnswer,
  RagDocument,
  RiskTier,
  Role,
  User,
} from "../../src/api/types.ts";

type Json = Record<string, unknown>;

export class HttpError extends Error {
  // Explicit fields instead of constructor parameter properties: `node tests/support/serve.ts` runs this file with
  // Node's type-stripping, which rejects syntax that needs a transform (parameter properties, enums, namespaces).
  readonly status: number;
  readonly code: string;
  readonly details?: { field: string; issue: string }[];
  constructor(status: number, code: string, message: string, details?: { field: string; issue: string }[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ---- seed users (context/03 section 1) ---------------------------------------------------------------------
export interface SeedUser extends User {
  password: string;
}
export const USERS: Record<"admin" | "alice" | "bob", SeedUser> = {
  admin: { id: "00000000-0000-4000-8000-000000000001", email: "admin@insure.local", full_name: "Admin User", role: "ADMIN", password: "Admin@123" },
  alice: { id: "00000000-0000-4000-8000-0000000000a1", email: "alice@example.com", full_name: "Alice Sharma", role: "CLIENT", password: "Client@123" },
  bob: { id: "00000000-0000-4000-8000-0000000000a2", email: "bob@example.com", full_name: "Bob Verma", role: "CLIENT", password: "Client@123" },
};
export type UserKey = keyof typeof USERS;

// ---- scoring (context/04 section 1) ----------------------------------------------------------------------------
export interface Scored {
  factors: { code: string; points: number }[];
  score: number;
  tier: RiskTier;
  decision: "APPROVED" | "DECLINED";
  premium: number | null;
  breakdown: { base_rate_bps: number; tier_multiplier_bps: number; deductible_factor_bps: number } | null;
}
const BASE_RATE: Record<ProductType, number> = { AUTO: 120, HEALTH: 180, HOME: 35 };
const RANGE: Record<ProductType, [number, number]> = { AUTO: [100_000, 5_000_000], HEALTH: [300_000, 10_000_000], HOME: [1_000_000, 50_000_000] };

export function scoreQuote(input: QuoteInput): Scored {
  const a = input.risk_attributes as unknown as Record<string, number | boolean>;
  const age = input.applicant_age;
  const factors: { code: string; points: number }[] = [
    { code: "BASE", points: 20 },
    { code: "AGE", points: age <= 24 ? 15 : age <= 34 ? 5 : age <= 54 ? 0 : age <= 64 ? 8 : 15 },
    { code: "PRIOR_CLAIMS", points: 6 * Math.min(input.prior_claims_count, 5) },
  ];
  if (input.product_type === "AUTO") {
    const va = a.vehicle_age_years as number;
    const km = a.annual_mileage as number;
    factors.push({ code: "VEHICLE_AGE", points: va <= 2 ? 0 : va <= 9 ? 3 : 8 });
    factors.push({ code: "ANNUAL_MILEAGE", points: km <= 10_000 ? 0 : km <= 20_000 ? 5 : 10 });
  } else if (input.product_type === "HEALTH") {
    const bmi = a.bmi as number;
    factors.push({ code: "SMOKER", points: a.smoker ? 20 : 0 });
    factors.push({ code: "BMI", points: bmi < 18.5 ? 5 : bmi < 25 ? 0 : bmi < 30 ? 5 : bmi < 35 ? 10 : 15 });
  } else {
    const pa = a.property_age_years as number;
    factors.push({ code: "PROPERTY_AGE", points: pa <= 10 ? 0 : pa <= 30 ? 5 : 10 });
    factors.push({ code: "FLOOD_ZONE", points: a.flood_zone ? 15 : 0 });
  }
  const score = Math.min(100, factors.reduce((s, f) => s + f.points, 0));
  const tier: RiskTier = score < 40 ? "LOW" : score < 60 ? "MEDIUM" : score < 80 ? "HIGH" : "VERY_HIGH";
  if (tier === "VERY_HIGH") return { factors, score, tier, decision: "DECLINED", premium: null, breakdown: null };
  const tierBps = tier === "LOW" ? 10_000 : tier === "MEDIUM" ? 12_500 : 16_000;
  const ratioBps = Math.floor((input.deductible_inr * 10_000) / input.coverage_amount_inr);
  const dedBps = ratioBps < 100 ? 11_000 : ratioBps < 500 ? 10_000 : 9_000;
  const num = BigInt(BASE_RATE[input.product_type]) * BigInt(input.coverage_amount_inr) * BigInt(tierBps) * BigInt(dedBps);
  const den = 10n ** 12n;
  const premium = Number((2n * num + den) / (2n * den));
  return { factors, score, tier, decision: "APPROVED", premium, breakdown: { base_rate_bps: BASE_RATE[input.product_type], tier_multiplier_bps: tierBps, deductible_factor_bps: dedBps } };
}

// ---- helpers ---------------------------------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const short = (id: string) => id.replace(/-/g, "").slice(0, 8).toUpperCase();


// ---- plans + client details helpers (mirror context/04 sections 7 and 8) ----------------------------------------
const plansHelpers = {
  premium: (coverage: number, bps: number) => Math.floor((2 * coverage * bps + 10000) / 20000),
};
const MASK = {
  name: (n: string) => n.split(/\s+/).map((w) => w.charAt(0) + "*".repeat(Math.max(w.length - 1, 0))).join(" "),
  dob: (d: string) => `${d.slice(0, 4)}-**-**`,
  phone: (p: string) => `******${p.slice(-4)}`,
  email: (e: string) => `${e.charAt(0)}***@${e.split("@")[1]}`,
  pan: (p: string) => `${p.slice(0, 5)}****${p.slice(-1)}`,
  aadhaar: (a: string) => `XXXX XXXX ${a}`,
  address: (a: ProfileInput["address"]) => ({ line1: `${a.line1.slice(0, 3)}***`, city: a.city, state: a.state, pincode: `${a.pincode.slice(0, 3)}***` }),
};
export function redactQuestion(text: string): { text: string; kinds: string[] } {
  const rules: [string, RegExp][] = [
    ["EMAIL", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
    ["CARD", /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g],
    ["AADHAAR", /(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)/g],
    ["PAN", /(?<![A-Za-z0-9])[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])/g],
    ["PHONE", /(?<!\d)(?:\+?91[ -]?|0)?[6-9]\d{9}(?!\d)/g],
  ];
  const kinds: string[] = [];
  let out = text;
  for (const [kind, re] of rules) {
    if (re.test(out)) kinds.push(kind);
    out = out.replace(re, `[${kind}]`);
  }
  return { text: out, kinds };
}
const PRODUCT_RANGE: Record<ProductType, [number, number]> = { AUTO: [100_000, 5_000_000], HEALTH: [300_000, 10_000_000], HOME: [1_000_000, 50_000_000] };

function mulberry32(seed: number) {
  let t = seed;
  return () => {
    t = (t + 0x6d2b79f5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

interface Ctx {
  user: User;
  params: string[];
  query: URLSearchParams;
  body: unknown;
  requestId: string;
}
type Handler = (ctx: Ctx) => { status: number; body: unknown };
interface Route {
  method: string;
  pattern: RegExp;
  roles: Role[] | "public";
  handler: Handler;
}

interface Fault {
  method: string;
  pattern: RegExp;
  status: number;
  code: string;
  message: string;
  times: number;
  details?: { field: string; issue: string }[];
}

export interface FakeGatewayOptions {
  seed?: number;
  /** wall clock in ms; defaults to Date.now */
  now?: () => number;
}

export function createFakeGateway(options: FakeGatewayOptions = {}) {
  const rand = mulberry32(options.seed ?? 20261201);
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
  const newId = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(rand() * 4)]}${hex(3)}-${hex(12)}`;
  let clockOffset = 0;
  const clock = () => (options.now ? options.now() : Date.now()) + clockOffset;
  const iso = (ms = clock()) => new Date(ms).toISOString();
  const today = () => iso().slice(0, 10);

  const state = {
    quotes: [] as Quote[],
    assessments: [] as Assessment[],
    policies: [] as Policy[],
    invoices: [] as Invoice[],
    payments: [] as Payment[],
    payouts: [] as Payout[],
    claims: [] as Claim[],
    ledger: [] as LedgerEntry[],
    audit: [] as AuditEvent[],
    notifications: [] as Notification[],
    ragDocs: [] as (RagDocument & { content: string })[],
    plans: [] as Plan[],
    profiles: new Map<string, unknown>(),
    health: { policy: "UP", claims: "UP", underwriting: "UP", billing: "UP", notify: "UP", gateway: "UP" } as Record<string, "UP" | "DOWN">,
  };
  const log: { method: string; path: string; status: number; auth: string | null }[] = [];
  const faults: Fault[] = [];
  const flags = { failActivationOnce: false, failClaimSyncOnce: false };

  const usersByKey = Object.values(USERS);
  const tokenFor = (user: User) => `fake.${user.id}`;
  const userFromToken = (token: string | null): SeedUser | null => {
    if (!token?.startsWith("fake.")) return null;
    return usersByKey.find((u) => u.id === token.slice(5)) ?? null;
  };

  // ---- events / notifications ------------------------------------------------------------------------------
  function emit(
    eventType: string,
    actor: { id: string | null; role: AuditEvent["actor_role"] },
    entity: { type: EntityType; id: string | null },
    summary: string,
    data: Json = {},
    notify?: { to: string; title: string; message: string },
    requestId: string | null = null,
  ) {
    state.audit.push({
      id: newId(), event_type: eventType, actor_user_id: actor.id, actor_role: actor.role, entity_type: entity.type,
      entity_id: entity.id, summary, data, request_id: requestId, created_at: iso(),
    });
    if (notify) {
      state.notifications.push({
        id: newId(), user_id: notify.to, event_type: eventType, title: notify.title, message: notify.message,
        entity_type: entity.type, entity_id: entity.id, read: false, read_at: null, created_at: iso(),
      });
    }
  }

  // ---- derived views -----------------------------------------------------------------------------------------
  const quoteView = (q: Quote): Quote =>
    q.status === "QUOTED" && clock() >= Date.parse(q.expires_at) ? { ...q, status: "EXPIRED" } : q;
  const policyView = (p: Policy): Policy =>
    p.status === "ACTIVE" && p.end_date !== null && p.end_date < today() ? { ...p, status: "EXPIRED" } : p;

  // ---- validation ----------------------------------------------------------------------------------------------
  const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  function validateQuote(body: unknown): QuoteInput {
    const issues: { field: string; issue: string }[] = [];
    const b = (body && typeof body === "object" ? body : {}) as Json;
    const known = ["product_type", "applicant_age", "prior_claims_count", "coverage_amount_inr", "deductible_inr", "risk_attributes"];
    for (const k of Object.keys(b)) if (!known.includes(k)) issues.push({ field: k, issue: "unknown field" });
    const product = b.product_type as ProductType;
    if (!["AUTO", "HEALTH", "HOME"].includes(product)) issues.push({ field: "product_type", issue: "must be AUTO, HEALTH or HOME" });
    if (!isInt(b.applicant_age) || b.applicant_age < 18 || b.applicant_age > 99) issues.push({ field: "applicant_age", issue: "must be an integer 18..99" });
    if (!isInt(b.prior_claims_count) || b.prior_claims_count < 0 || b.prior_claims_count > 10) issues.push({ field: "prior_claims_count", issue: "must be an integer 0..10" });
    const range = RANGE[product];
    if (range) {
      if (!isInt(b.coverage_amount_inr) || b.coverage_amount_inr < range[0] || b.coverage_amount_inr > range[1]) {
        issues.push({ field: "coverage_amount_inr", issue: `must be an integer between ${range[0]} and ${range[1]}` });
      } else if (!isInt(b.deductible_inr) || b.deductible_inr < 0 || b.deductible_inr > Math.floor(b.coverage_amount_inr / 5)) {
        issues.push({ field: "deductible_inr", issue: "must be an integer between 0 and 20% of coverage" });
      }
    }
    if (!isInt(b.deductible_inr) && !issues.some((i) => i.field === "deductible_inr")) issues.push({ field: "deductible_inr", issue: "must be an integer" });
    const ra = (b.risk_attributes && typeof b.risk_attributes === "object" ? b.risk_attributes : {}) as Json;
    const spec: Record<ProductType, [string, (v: unknown) => boolean, string][]> = {
      AUTO: [["vehicle_age_years", (v) => isInt(v) && v >= 0 && v <= 30, "integer 0..30"], ["annual_mileage", (v) => isInt(v) && v >= 0 && v <= 100_000, "integer 0..100000"]],
      HEALTH: [["smoker", (v) => typeof v === "boolean", "boolean"], ["bmi", (v) => typeof v === "number" && v >= 10 && v <= 60, "number 10.0..60.0"]],
      HOME: [["property_age_years", (v) => isInt(v) && v >= 0 && v <= 200, "integer 0..200"], ["flood_zone", (v) => typeof v === "boolean", "boolean"]],
    };
    if (spec[product]) {
      for (const [k, ok, what] of spec[product]) if (!ok(ra[k])) issues.push({ field: `risk_attributes.${k}`, issue: `must be ${what}` });
      for (const k of Object.keys(ra)) if (!spec[product].some(([n]) => n === k)) issues.push({ field: `risk_attributes.${k}`, issue: "unknown field" });
    }
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    return b as unknown as QuoteInput;
  }

  function pageParams(q: URLSearchParams) {
    const page = q.has("page") ? Number(q.get("page")) : 1;
    const size = q.has("page_size") ? Number(q.get("page_size")) : 20;
    const issues: { field: string; issue: string }[] = [];
    if (!Number.isInteger(page) || page < 1) issues.push({ field: "page", issue: "must be >= 1" });
    if (!Number.isInteger(size) || size < 1 || size > 100) issues.push({ field: "page_size", issue: "must be 1..100" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    return { page, size };
  }
  function paged<T>(items: T[], q: URLSearchParams, extra: Json = {}) {
    const { page, size } = pageParams(q);
    const newestFirst = [...items].reverse();
    return { status: 200, body: { items: newestFirst.slice((page - 1) * size, page * size), page, page_size: size, total: items.length, ...extra } };
  }
  const own = <T extends { owner_user_id: string }>(user: User, items: T[]) => (user.role === "ADMIN" ? items : items.filter((i) => i.owner_user_id === user.id));
  const notFound = (what: string) => new HttpError(404, "NOT_FOUND", `${what} not found.`);
  const object = (body: unknown): Json => {
    if (body === undefined) return {};
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "body", issue: "must be an object" }]);
    return body as Json;
  };
  const claimNumber = (id: string) => `CLM-${short(id)}`;

  // ---- routes ----------------------------------------------------------------------------------------------------
  const routes: Route[] = [];
  const route = (method: string, path: string, roles: Role[] | "public", handler: Handler) => {
    routes.push({ method, pattern: new RegExp(`^${path.replace(/:id/g, "([^/]+)")}$`), roles, handler });
  };
  const ANY: Role[] = ["CLIENT", "ADMIN"];

  route("POST", "/auth/login", "public", ({ body, requestId }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    if (typeof b.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) issues.push({ field: "email", issue: "must be a valid email" });
    if (typeof b.password !== "string" || b.password.length < 1 || b.password.length > 128) issues.push({ field: "password", issue: "must be 1..128 characters" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const user = usersByKey.find((u) => u.email === b.email && u.password === b.password);
    if (!user) {
      emit("AUTH_LOGIN_FAILED", { id: null, role: "ANONYMOUS" }, { type: "USER", id: null }, "Login failed", { email: b.email }, undefined, requestId);
      throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
    }
    emit("AUTH_LOGIN_SUCCEEDED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, `${user.email} signed in`, {}, undefined, requestId);
    const { password: _pw, ...publicUser } = user;
    return { status: 200, body: { access_token: tokenFor(user), token_type: "Bearer", expires_in: 3600, user: publicUser } };
  });
  route("GET", "/auth/me", ANY, ({ user }) => ({ status: 200, body: user }));
  route("GET", "/system/health", ["ADMIN"], () => {
    const ports: Record<string, number> = { gateway: 8000, policy: 8001, claims: 8002, underwriting: 8003, billing: 8004, notify: 8005 };
    const services = Object.keys(ports).map((name, i) => ({ name, port: ports[name], status: state.health[name], latency_ms: 3 + i }));
    return { status: 200, body: { status: services.every((s) => s.status === "UP") ? "UP" : "DEGRADED", checked_at: iso(), services } };
  });

  // quotes + policies
  route("POST", "/quotes", ["CLIENT"], ({ user, body, requestId }) => {
    const input = validateQuote(body);
    const s = scoreQuote(input);
    const now = clock();
    const assessment: Assessment = {
      id: newId(), requested_by_user_id: user.id, input, risk_score: s.score, risk_tier: s.tier, decision: s.decision,
      factors: s.factors, annual_premium_inr: s.premium, premium_breakdown: s.breakdown, created_at: iso(now),
    };
    state.assessments.push(assessment);
    const quote: Quote = {
      ...input, id: newId(), owner_user_id: user.id, status: s.decision === "DECLINED" ? "DECLINED" : "QUOTED",
      assessment_id: assessment.id, risk_score: s.score, risk_tier: s.tier, decision: s.decision, annual_premium_inr: s.premium,
      currency: "INR", expires_at: iso(now + 24 * 3600_000), created_at: iso(now),
    };
    state.quotes.push(quote);
    emit("QUOTE_CREATED", { id: user.id, role: user.role }, { type: "QUOTE", id: quote.id }, `Quote for ${input.product_type}`, {}, undefined, requestId);
    return { status: 201, body: quote };
  });
  route("GET", "/quotes", ANY, ({ user, query }) => {
    let items = own(user, state.quotes).map(quoteView);
    if (query.get("status")) items = items.filter((q) => q.status === query.get("status"));
    if (query.get("product_type")) items = items.filter((q) => q.product_type === query.get("product_type"));
    return paged(items, query);
  });
  route("GET", "/quotes/:id", ANY, ({ user, params }) => {
    const q = own(user, state.quotes).find((x) => x.id === params[0]);
    if (!q) throw notFound("Quote");
    return { status: 200, body: quoteView(q) };
  });

  route("POST", "/policies", ["CLIENT"], ({ user, body, requestId }) => {
    const b = object(body);
    if (typeof b.quote_id !== "string" || !UUID_RE.test(b.quote_id) || Object.keys(b).length !== 1) {
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "quote_id", issue: "must be a UUID" }]);
    }
    const stored = state.quotes.find((q) => q.id === b.quote_id && q.owner_user_id === user.id);
    if (!stored) throw notFound("Quote");
    if (stored.status === "CONVERTED") throw new HttpError(409, "QUOTE_ALREADY_USED", "This quote has already been used to buy a policy.");
    const q = quoteView(stored);
    if (q.status === "EXPIRED") throw new HttpError(422, "QUOTE_EXPIRED", "This quote has expired. Please request a new one.");
    if (q.status === "DECLINED" || q.annual_premium_inr === null) throw new HttpError(422, "QUOTE_DECLINED", "A declined quote cannot be converted to a policy.");
    const policyId = newId();
    const invoice: Invoice = {
      id: newId(), invoice_number: `INV-${short(policyId)}`, policy_id: policyId, owner_user_id: user.id, amount_inr: q.annual_premium_inr,
      currency: "INR", status: "OPEN", due_date: iso(clock() + 14 * 86400_000).slice(0, 10), paid_at: null, policy_synced: false, created_at: iso(),
    };
    const policy: Policy = {
      id: policyId, policy_number: `POL-${short(policyId)}`, owner_user_id: user.id, quote_id: q.id, product_type: q.product_type,
      status: "PENDING_PAYMENT", coverage_amount_inr: q.coverage_amount_inr, deductible_inr: q.deductible_inr, annual_premium_inr: q.annual_premium_inr,
      currency: "INR", risk_score: q.risk_score, risk_tier: q.risk_tier, start_date: null, end_date: null, invoice_id: invoice.id,
      cancelled_at: null, cancel_reason: null, created_at: iso(), updated_at: iso(),
    };
    state.invoices.push(invoice);
    state.policies.push(policy);
    stored.status = "CONVERTED";
    emit("POLICY_CREATED", { id: user.id, role: user.role }, { type: "POLICY", id: policyId }, `${policy.policy_number} created`, {}, undefined, requestId);
    return { status: 201, body: policy };
  });
  route("GET", "/policies", ANY, ({ user, query }) => {
    let items = own(user, state.policies).map(policyView);
    if (query.get("status")) items = items.filter((p) => p.status === query.get("status"));
    if (query.get("product_type")) items = items.filter((p) => p.product_type === query.get("product_type"));
    const owner = query.get("owner_user_id");
    if (owner && user.role === "ADMIN") items = items.filter((p) => p.owner_user_id === owner);
    return paged(items, query);
  });
  route("GET", "/policies/stats", ["ADMIN"], () => {
    const all = state.policies.map(policyView);
    const by_status = { PENDING_PAYMENT: 0, ACTIVE: 0, CANCELLED: 0, EXPIRED: 0 } as Record<Policy["status"], number>;
    const by_product = { AUTO: 0, HEALTH: 0, HOME: 0 } as Record<ProductType, number>;
    for (const p of all) {
      by_status[p.status]++;
      by_product[p.product_type]++;
    }
    return { status: 200, body: { total: all.length, by_status, by_product, active_premium_total_inr: all.filter((p) => p.status === "ACTIVE").reduce((s, p) => s + p.annual_premium_inr, 0) } };
  });
  route("GET", "/policies/:id", ANY, ({ user, params }) => {
    const p = own(user, state.policies).find((x) => x.id === params[0]);
    if (!p) throw notFound("Policy");
    return { status: 200, body: policyView(p) };
  });
  route("POST", "/policies/:id/cancel", ANY, ({ user, params, body, requestId }) => {
    const b = object(body);
    if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 500)) {
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "reason", issue: "must be a string of at most 500 characters" }]);
    }
    const p = own(user, state.policies).find((x) => x.id === params[0]);
    if (!p) throw notFound("Policy");
    if (p.status !== "PENDING_PAYMENT" && p.status !== "ACTIVE") throw new HttpError(409, "INVALID_STATE_TRANSITION", `A ${p.status.toLowerCase()} policy cannot be cancelled.`);
    const invoice = state.invoices.find((i) => i.id === p.invoice_id);
    if (p.status === "PENDING_PAYMENT" && invoice) {
      if (invoice.status === "PAID") throw new HttpError(409, "INVOICE_ALREADY_PAID", "The invoice has been paid; the policy is being activated.");
      invoice.status = "VOID";
    }
    p.status = "CANCELLED";
    p.cancelled_at = iso();
    p.cancel_reason = (b.reason as string | undefined) ?? null;
    p.updated_at = iso();
    emit("POLICY_CANCELLED", { id: user.id, role: user.role }, { type: "POLICY", id: p.id }, `${p.policy_number} cancelled`, {}, { to: p.owner_user_id, title: "Policy cancelled", message: `${p.policy_number} has been cancelled.` }, requestId);
    return { status: 200, body: p };
  });

  route("GET", "/underwriting/assessments", ["ADMIN"], ({ query }) => {
    let items = state.assessments;
    if (query.get("decision")) items = items.filter((a) => a.decision === query.get("decision"));
    if (query.get("risk_tier")) items = items.filter((a) => a.risk_tier === query.get("risk_tier"));
    if (query.get("product_type")) items = items.filter((a) => a.input.product_type === query.get("product_type"));
    return paged(items, query);
  });
  route("GET", "/underwriting/assessments/:id", ["ADMIN"], ({ params }) => {
    const a = state.assessments.find((x) => x.id === params[0]);
    if (!a) throw notFound("Assessment");
    return { status: 200, body: a };
  });

  // claims
  route("POST", "/claims", ["CLIENT"], ({ user, body, requestId }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    const keys = ["policy_id", "claim_type", "incident_date", "description", "claimed_amount_inr"];
    for (const k of Object.keys(b)) if (!keys.includes(k)) issues.push({ field: k, issue: "unknown field" });
    if (typeof b.policy_id !== "string" || !UUID_RE.test(b.policy_id)) issues.push({ field: "policy_id", issue: "must be a UUID" });
    if (!["ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"].includes(b.claim_type as string)) issues.push({ field: "claim_type", issue: "invalid claim type" });
    if (typeof b.incident_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.incident_date)) issues.push({ field: "incident_date", issue: "must be YYYY-MM-DD" });
    else if (b.incident_date > today()) issues.push({ field: "incident_date", issue: "must not be in the future" });
    if (typeof b.description !== "string" || b.description.length < 10 || b.description.length > 2000) issues.push({ field: "description", issue: "must be 10..2000 characters" });
    if (!isInt(b.claimed_amount_inr) || b.claimed_amount_inr < 1) issues.push({ field: "claimed_amount_inr", issue: "must be an integer >= 1" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const p = state.policies.find((x) => x.id === b.policy_id && x.owner_user_id === user.id);
    if (!p) throw notFound("Policy");
    if (p.status !== "ACTIVE") throw new HttpError(422, "POLICY_NOT_ACTIVE", "Claims can only be filed against an active policy.");
    if (!p.start_date || !p.end_date || (b.incident_date as string) < p.start_date || (b.incident_date as string) > p.end_date) {
      throw new HttpError(422, "INCIDENT_OUTSIDE_COVERAGE_PERIOD", "The incident date is outside the policy's coverage period.");
    }
    if ((b.claimed_amount_inr as number) > p.coverage_amount_inr) throw new HttpError(422, "CLAIM_EXCEEDS_COVERAGE", "The claimed amount exceeds the policy's coverage amount.");
    const id = newId();
    const claim: Claim = {
      id, claim_number: claimNumber(id), policy_id: p.id, owner_user_id: user.id, status: "SUBMITTED", claim_type: b.claim_type as Claim["claim_type"],
      incident_date: b.incident_date as string, description: b.description as string, claimed_amount_inr: b.claimed_amount_inr as number,
      approved_amount_inr: null, rejection_reason: null, reviewer_user_id: null, payout_id: null,
      policy_snapshot: { product_type: p.product_type, coverage_amount_inr: p.coverage_amount_inr, deductible_inr: p.deductible_inr },
      status_history: [{ status: "SUBMITTED", changed_at: iso(), changed_by_user_id: user.id, note: null }], created_at: iso(), updated_at: iso(),
    };
    state.claims.push(claim);
    emit("CLAIM_SUBMITTED", { id: user.id, role: user.role }, { type: "CLAIM", id }, `${claim.claim_number} submitted`, { from_status: null, to_status: "SUBMITTED" }, { to: user.id, title: "Claim received", message: `We've received ${claim.claim_number}.` }, requestId);
    return { status: 201, body: claim };
  });
  route("GET", "/claims", ANY, ({ user, query }) => {
    let items = own(user, state.claims);
    if (query.get("status")) items = items.filter((c) => c.status === query.get("status"));
    if (query.get("policy_id")) items = items.filter((c) => c.policy_id === query.get("policy_id"));
    const owner = query.get("owner_user_id");
    if (owner && user.role === "ADMIN") items = items.filter((c) => c.owner_user_id === owner);
    return paged(items, query);
  });
  route("GET", "/claims/stats", ["ADMIN"], () => {
    const by_status = { SUBMITTED: 0, UNDER_REVIEW: 0, APPROVED: 0, REJECTED: 0, PAID: 0 } as Record<ClaimStatus, number>;
    for (const c of state.claims) by_status[c.status]++;
    return {
      status: 200,
      body: {
        total: state.claims.length, by_status, total_claimed_inr: state.claims.reduce((s, c) => s + c.claimed_amount_inr, 0),
        total_approved_inr: state.claims.reduce((s, c) => s + (c.approved_amount_inr ?? 0), 0),
        total_paid_inr: state.claims.filter((c) => c.status === "PAID").reduce((s, c) => s + (c.approved_amount_inr ?? 0), 0),
      },
    };
  });
  route("GET", "/claims/:id", ANY, ({ user, params }) => {
    const c = own(user, state.claims).find((x) => x.id === params[0]);
    if (!c) throw notFound("Claim");
    return { status: 200, body: c };
  });
  type Actor = { id: string | null; role: AuditEvent["actor_role"] };
  const transition = (c: Claim, to: ClaimStatus, user: Actor, note: string | null, requestId: string, extra: () => void = () => {}) => {
    const from = c.status;
    extra();
    c.status = to;
    c.updated_at = iso();
    c.status_history.push({ status: to, changed_at: iso(), changed_by_user_id: user.id, note });
    const titles: Partial<Record<ClaimStatus, string>> = { UNDER_REVIEW: "Claim under review", APPROVED: "Claim approved", REJECTED: "Claim rejected", PAID: "Claim paid" };
    emit(`CLAIM_${to}`, { id: user.id, role: user.role }, { type: "CLAIM", id: c.id }, `${c.claim_number} ${from} -> ${to}`, { from_status: from, to_status: to }, { to: c.owner_user_id, title: titles[to] ?? "Claim updated", message: `${c.claim_number} is now ${to.replace("_", " ").toLowerCase()}.` }, requestId);
  };
  const claimFor = (id: string) => {
    const c = state.claims.find((x) => x.id === id);
    if (!c) throw notFound("Claim");
    return c;
  };
  const optionalNote = (b: Json) => {
    if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 500)) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "note", issue: "must be a string of at most 500 characters" }]);
    return (b.note as string | undefined) ?? null;
  };
  route("POST", "/claims/:id/review", ["ADMIN"], ({ user, params, body, requestId }) => {
    const note = optionalNote(object(body));
    const c = claimFor(params[0]);
    if (c.status !== "SUBMITTED") throw new HttpError(409, "INVALID_STATE_TRANSITION", `A ${c.status.toLowerCase().replace("_", " ")} claim cannot be moved to review.`);
    transition(c, "UNDER_REVIEW", user, note, requestId, () => { c.reviewer_user_id = user.id; });
    return { status: 200, body: c };
  });
  route("POST", "/claims/:id/approve", ["ADMIN"], ({ user, params, body, requestId }) => {
    const b = object(body);
    if (!isInt(b.approved_amount_inr) || b.approved_amount_inr < 1) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "approved_amount_inr", issue: "must be an integer >= 1" }]);
    const note = optionalNote(b);
    const c = claimFor(params[0]);
    if (c.status !== "UNDER_REVIEW") throw new HttpError(409, "INVALID_STATE_TRANSITION", `A ${c.status.toLowerCase().replace("_", " ")} claim cannot be approved.`);
    const max = Math.max(0, Math.min(c.claimed_amount_inr, c.policy_snapshot.coverage_amount_inr) - c.policy_snapshot.deductible_inr);
    if (b.approved_amount_inr > max) throw new HttpError(422, "APPROVED_AMOUNT_EXCEEDS_LIMIT", `Approved amount exceeds the maximum payable of ₹${max}.`);
    const payoutId = newId();
    state.payouts.push({
      id: payoutId, payout_number: `PAY-${short(payoutId)}`, claim_id: c.id, policy_id: c.policy_id, owner_user_id: c.owner_user_id, amount_inr: b.approved_amount_inr,
      currency: "INR", status: "PENDING", paid_at: null, claim_synced: false, created_at: iso(),
    });
    transition(c, "APPROVED", user, note, requestId, () => { c.approved_amount_inr = b.approved_amount_inr as number; c.payout_id = payoutId; });
    return { status: 200, body: c };
  });
  route("POST", "/claims/:id/reject", ["ADMIN"], ({ user, params, body, requestId }) => {
    const b = object(body);
    if (typeof b.reason !== "string" || b.reason.trim().length < 10 || b.reason.length > 500) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "reason", issue: "must be 10..500 characters" }]);
    const c = claimFor(params[0]);
    if (c.status !== "UNDER_REVIEW") throw new HttpError(409, "INVALID_STATE_TRANSITION", `A ${c.status.toLowerCase().replace("_", " ")} claim cannot be rejected.`);
    transition(c, "REJECTED", user, null, requestId, () => { c.rejection_reason = (b.reason as string).trim(); });
    return { status: 200, body: c };
  });

  // billing
  route("GET", "/billing/invoices", ANY, ({ user, query }) => {
    let items = own(user, state.invoices);
    if (query.get("status")) items = items.filter((i) => i.status === query.get("status"));
    if (query.get("policy_id")) items = items.filter((i) => i.policy_id === query.get("policy_id"));
    return paged(items, query);
  });
  route("GET", "/billing/invoices/:id", ANY, ({ user, params }) => {
    const i = own(user, state.invoices).find((x) => x.id === params[0]);
    if (!i) throw notFound("Invoice");
    return { status: 200, body: i };
  });
  const postLedger = (txn: string, debit: LedgerEntry["account"], credit: LedgerEntry["account"], amount: number, ref: LedgerEntry["ref_type"], refId: string) => {
    for (const [account, direction] of [[debit, "DEBIT"], [credit, "CREDIT"]] as const) {
      state.ledger.push({ id: newId(), seq: state.ledger.length + 1, txn_id: txn, account, direction, amount_inr: amount, ref_type: ref, ref_id: refId, created_at: iso() });
    }
  };
  route("POST", "/billing/invoices/:id/pay", ["CLIENT"], ({ user, params, body, requestId }) => {
    const b = object(body);
    const pm = b.payment_method as Json | undefined;
    const token = pm && typeof pm === "object" ? pm.token : undefined;
    if (!pm || pm.type !== "CARD" || typeof token !== "string" || !/^tok_[A-Za-z0-9_]+$/.test(token)) {
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "payment_method.token", issue: "must match ^tok_[A-Za-z0-9_]+$" }]);
    }
    const inv = state.invoices.find((x) => x.id === params[0] && x.owner_user_id === user.id);
    if (!inv) throw notFound("Invoice");
    if (inv.status === "VOID") throw new HttpError(409, "INVOICE_NOT_PAYABLE", "This invoice has been voided and cannot be paid.");
    if (inv.status === "PAID" && inv.policy_synced) throw new HttpError(409, "INVOICE_ALREADY_PAID", "This invoice has already been paid.");
    const activate = () => {
      if (flags.failActivationOnce) {
        flags.failActivationOnce = false;
        throw new HttpError(502, "UPSTREAM_UNAVAILABLE", "We couldn't reach the policy service to activate your policy.");
      }
      const p = state.policies.find((x) => x.id === inv.policy_id);
      if (p && p.status === "PENDING_PAYMENT") {
        p.status = "ACTIVE";
        p.start_date = (inv.paid_at as string).slice(0, 10);
        p.end_date = new Date(Date.parse(`${p.start_date}T00:00:00Z`) + 364 * 86400_000).toISOString().slice(0, 10);
        p.updated_at = iso();
        emit("POLICY_ACTIVATED", { id: null, role: "SYSTEM" }, { type: "POLICY", id: p.id }, `${p.policy_number} activated`, {}, { to: p.owner_user_id, title: "Policy active", message: `${p.policy_number} is now active.` }, requestId);
      }
      inv.policy_synced = true;
    };
    if (inv.status === "PAID") {
      activate();
      const prior = state.payments.find((x) => x.invoice_id === inv.id && x.status === "SUCCEEDED") as Payment;
      return { status: 200, body: { invoice: inv, payment: prior } };
    }
    if (token === "tok_declined") {
      const failed: Payment = { id: newId(), invoice_id: inv.id, amount_inr: inv.amount_inr, status: "FAILED", failure_code: "CARD_DECLINED", created_at: iso() };
      state.payments.push(failed);
      emit("PAYMENT_FAILED", { id: user.id, role: user.role }, { type: "PAYMENT", id: failed.id }, "Payment declined", {}, { to: user.id, title: "Payment declined", message: `Your payment for ${inv.invoice_number} was declined.` }, requestId);
      throw new HttpError(402, "PAYMENT_DECLINED", "Your card was declined. Please try a different card.");
    }
    const payment: Payment = { id: newId(), invoice_id: inv.id, amount_inr: inv.amount_inr, status: "SUCCEEDED", failure_code: null, created_at: iso() };
    state.payments.push(payment);
    inv.status = "PAID";
    inv.paid_at = iso();
    postLedger(newId(), "CASH", "PREMIUM_REVENUE", inv.amount_inr, "INVOICE", inv.id);
    emit("PAYMENT_SUCCEEDED", { id: user.id, role: user.role }, { type: "PAYMENT", id: payment.id }, `Payment for ${inv.invoice_number}`, {}, undefined, requestId);
    activate();
    return { status: 200, body: { invoice: inv, payment } };
  });
  route("GET", "/billing/payouts", ANY, ({ user, query }) => {
    let items = own(user, state.payouts);
    if (query.get("status")) items = items.filter((p) => p.status === query.get("status"));
    if (query.get("claim_id")) items = items.filter((p) => p.claim_id === query.get("claim_id"));
    return paged(items, query);
  });
  route("GET", "/billing/payouts/:id", ANY, ({ user, params }) => {
    const p = own(user, state.payouts).find((x) => x.id === params[0]);
    if (!p) throw notFound("Payout");
    return { status: 200, body: p };
  });
  route("POST", "/billing/payouts/:id/disburse", ["ADMIN"], ({ user, params, requestId }) => {
    const p = state.payouts.find((x) => x.id === params[0]);
    if (!p) throw notFound("Payout");
    if (p.status === "PAID" && p.claim_synced) throw new HttpError(409, "PAYOUT_ALREADY_DISBURSED", "This payout has already been disbursed.");
    if (p.status === "PENDING") {
      p.status = "PAID";
      p.paid_at = iso();
      postLedger(newId(), "CLAIMS_EXPENSE", "CASH", p.amount_inr, "PAYOUT", p.id);
      emit("PAYOUT_DISBURSED", { id: user.id, role: user.role }, { type: "PAYOUT", id: p.id }, `${p.payout_number} disbursed`, {}, undefined, requestId);
    }
    if (flags.failClaimSyncOnce) {
      flags.failClaimSyncOnce = false;
      throw new HttpError(502, "UPSTREAM_UNAVAILABLE", "The payout was disbursed but the claims service could not be updated.");
    }
    const c = claimFor(p.claim_id);
    if (c.status === "APPROVED") transition(c, "PAID", { id: null, role: "SYSTEM" }, null, requestId);
    p.claim_synced = true;
    return { status: 200, body: p };
  });
  route("GET", "/billing/ledger", ["ADMIN"], ({ query }) => {
    let items = state.ledger;
    if (query.get("account")) items = items.filter((e) => e.account === query.get("account"));
    if (query.get("ref_type")) items = items.filter((e) => e.ref_type === query.get("ref_type"));
    if (query.get("ref_id")) items = items.filter((e) => e.ref_id === query.get("ref_id"));
    return paged(items, query);
  });
  route("GET", "/billing/summary", ["ADMIN"], () => {
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const collected = sum(state.ledger.filter((e) => e.account === "PREMIUM_REVENUE" && e.direction === "CREDIT").map((e) => e.amount_inr));
    const paid = sum(state.ledger.filter((e) => e.account === "CLAIMS_EXPENSE" && e.direction === "DEBIT").map((e) => e.amount_inr));
    return {
      status: 200,
      body: {
        premiums_collected_inr: collected, claims_paid_inr: paid,
        pending_payouts_inr: sum(state.payouts.filter((p) => p.status === "PENDING").map((p) => p.amount_inr)),
        open_invoices_inr: sum(state.invoices.filter((i) => i.status === "OPEN").map((i) => i.amount_inr)),
        net_position_inr: collected - paid,
      },
    };
  });

  // notifications + audit
  route("GET", "/notifications", ANY, ({ user, query }) => {
    const mine = state.notifications.filter((n) => n.user_id === user.id);
    const unread = query.get("unread");
    const items = unread === "true" ? mine.filter((n) => !n.read) : unread === "false" ? mine.filter((n) => n.read) : mine;
    return paged(items, query, { unread_count: mine.filter((n) => !n.read).length });
  });
  route("POST", "/notifications/read-all", ANY, ({ user }) => {
    let updated = 0;
    for (const n of state.notifications) {
      if (n.user_id === user.id && !n.read) {
        n.read = true;
        n.read_at = iso();
        updated++;
      }
    }
    return { status: 200, body: { updated } };
  });
  route("POST", "/notifications/:id/read", ANY, ({ user, params }) => {
    const n = state.notifications.find((x) => x.id === params[0] && x.user_id === user.id);
    if (!n) throw notFound("Notification");
    if (!n.read) {
      n.read = true;
      n.read_at = iso();
    }
    return { status: 200, body: n };
  });
  // ---- plan catalog + recommendation (02 section 2.1, 04 section 7) --------------------------------------------
  const TAG = /^[a-z0-9-]{2,24}$/;
  const planIssues = (b: Json): { field: string; issue: string }[] => {
    const issues: { field: string; issue: string }[] = [];
    const known = ["product_type", "name", "tagline", "description", "min_coverage_inr", "max_coverage_inr", "indicative_rate_bps", "benefits", "exclusions", "tags"];
    for (const k of Object.keys(b)) if (!known.includes(k)) issues.push({ field: k, issue: "unknown field" });
    const product = b.product_type as ProductType;
    if (!PRODUCT_RANGE[product]) issues.push({ field: "product_type", issue: "must be AUTO, HEALTH or HOME" });
    if (typeof b.name !== "string" || b.name.trim().length < 3 || b.name.trim().length > 80) issues.push({ field: "name", issue: "must be 3..80 characters" });
    if (typeof b.tagline !== "string" || b.tagline.length > 120) issues.push({ field: "tagline", issue: "must be at most 120 characters" });
    if (typeof b.description !== "string" || b.description.length > 1000) issues.push({ field: "description", issue: "must be at most 1000 characters" });
    const range = PRODUCT_RANGE[product];
    for (const k of ["min_coverage_inr", "max_coverage_inr"] as const) {
      const v = b[k];
      if (!isInt(v) || (range && (v < range[0] || v > range[1]))) issues.push({ field: k, issue: "must be an integer inside the product's coverage range" });
    }
    if (isInt(b.min_coverage_inr) && isInt(b.max_coverage_inr) && b.min_coverage_inr >= b.max_coverage_inr) issues.push({ field: "max_coverage_inr", issue: "must be greater than min_coverage_inr" });
    if (!isInt(b.indicative_rate_bps) || b.indicative_rate_bps < 10 || b.indicative_rate_bps > 2000) issues.push({ field: "indicative_rate_bps", issue: "must be an integer 10..2000" });
    for (const k of ["benefits", "exclusions"] as const) {
      const v = b[k];
      if (!Array.isArray(v) || v.length > 12 || v.some((x) => typeof x !== "string" || x.length < 3 || x.length > 120)) issues.push({ field: k, issue: "at most 12 items of 3..120 characters" });
    }
    const tags = b.tags;
    if (!Array.isArray(tags) || tags.length > 8 || new Set(tags).size !== tags.length || tags.some((x) => typeof x !== "string" || !TAG.test(x))) issues.push({ field: "tags", issue: "at most 8 unique tags matching ^[a-z0-9-]{2,24}$" });
    return issues;
  };
  const planInput = (body: unknown): Json => {
    const b = object(body);
    const issues = planIssues(b);
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    return b;
  };
  const nameTaken = (b: Json, exceptId?: string) =>
    state.plans.some((p) => p.id !== exceptId && p.product_type === b.product_type && p.name.toLowerCase() === (b.name as string).trim().toLowerCase());
  const planEvent = (type: string, plan: Plan, user: User, requestId: string) =>
    emit(type, { id: user.id, role: user.role }, { type: "PLAN", id: plan.id }, `Plan '${plan.name}' ${type.replace("PLAN_", "").toLowerCase()}`, { product_type: plan.product_type }, undefined, requestId);

  route("POST", "/plans/recommend", ANY, ({ body }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (!["product_type", "desired_coverage_inr", "max_annual_budget_inr", "priorities"].includes(k)) issues.push({ field: k, issue: "unknown field" });
    const product = b.product_type as ProductType;
    const range = PRODUCT_RANGE[product];
    if (!range) issues.push({ field: "product_type", issue: "must be AUTO, HEALTH or HOME" });
    if (!isInt(b.desired_coverage_inr) || (range && (b.desired_coverage_inr < range[0] || b.desired_coverage_inr > range[1]))) issues.push({ field: "desired_coverage_inr", issue: "must be an integer inside the product's coverage range" });
    if (b.max_annual_budget_inr !== undefined && (!isInt(b.max_annual_budget_inr) || b.max_annual_budget_inr < 1)) issues.push({ field: "max_annual_budget_inr", issue: "must be an integer >= 1" });
    const pri = b.priorities;
    if (pri !== undefined && (!Array.isArray(pri) || pri.length > 5 || pri.some((x) => typeof x !== "string" || !TAG.test(x)))) issues.push({ field: "priorities", issue: "at most 5 tags matching ^[a-z0-9-]{2,24}$" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const desired = b.desired_coverage_inr as number;
    const budget = b.max_annual_budget_inr as number | undefined;
    const priorities = [...new Set(((pri as string[] | undefined) ?? []).map((x) => x.toLowerCase()))];
    const rows = state.plans
      .filter((p) => p.status === "ACTIVE" && p.product_type === product && p.min_coverage_inr <= desired && desired <= p.max_coverage_inr)
      .map((p) => {
        const premium = plansHelpers.premium(desired, p.indicative_rate_bps);
        const matched = priorities.filter((t) => p.tags.includes(t));
        const budgetPts = budget === undefined ? 15 : premium <= budget ? 30 : premium * 100 <= budget * 120 ? 12 : 0;
        const priPts = priorities.length === 0 ? 10 : Math.floor((20 * matched.length) / priorities.length);
        const benefitsPts = Math.min(10, p.benefits.length);
        return {
          plan: p, score: 40 + budgetPts + priPts + benefitsPts, indicative_annual_premium_inr: premium,
          within_budget: budget === undefined ? null : premium <= budget,
          budget_over_pct: budget === undefined ? null : premium <= budget ? 0 : Math.ceil(((premium - budget) * 100) / budget),
          matched_tags: matched, score_breakdown: { coverage: 40, budget: budgetPts, priorities: priPts, benefits: benefitsPts },
        };
      })
      .sort((a, c) => c.score - a.score || a.indicative_annual_premium_inr - c.indicative_annual_premium_inr || a.plan.name.localeCompare(c.plan.name))
      .slice(0, 5);
    return { status: 200, body: { recommendations: rows, best_plan_id: rows[0]?.plan.id ?? null } };
  });
  route("GET", "/plans", ANY, ({ user, query }) => {
    let items = user.role === "ADMIN" ? state.plans : state.plans.filter((p) => p.status === "ACTIVE");
    if (user.role === "ADMIN" && query.get("status")) items = items.filter((p) => p.status === query.get("status"));
    if (query.get("product_type")) items = items.filter((p) => p.product_type === query.get("product_type"));
    if (query.get("tag")) items = items.filter((p) => p.tags.includes(query.get("tag") as string));
    const q = query.get("q")?.toLowerCase();
    if (q) items = items.filter((p) => [p.name, p.tagline, p.description, ...p.tags].some((x) => x.toLowerCase().includes(q)));
    return paged(items, query);
  });
  route("GET", "/plans/:id", ANY, ({ user, params }) => {
    const p = state.plans.find((x) => x.id === params[0] && (user.role === "ADMIN" || x.status === "ACTIVE"));
    if (!p) throw notFound("Plan");
    return { status: 200, body: p };
  });
  route("POST", "/plans", ["ADMIN"], ({ user, body, requestId }) => {
    const b = planInput(body);
    if (nameTaken(b)) throw new HttpError(409, "PLAN_NAME_TAKEN", "A plan with this name already exists for this product.");
    const plan = { ...(b as unknown as PlanInput), name: (b.name as string).trim(), id: newId(), status: "ACTIVE", created_at: iso(), updated_at: iso() } as Plan;
    state.plans.push(plan);
    planEvent("PLAN_CREATED", plan, user, requestId);
    return { status: 201, body: plan };
  });
  route("PUT", "/plans/:id", ["ADMIN"], ({ user, params, body, requestId }) => {
    const b = planInput(body);
    const plan = state.plans.find((x) => x.id === params[0]);
    if (!plan) throw notFound("Plan");
    if (nameTaken(b, plan.id)) throw new HttpError(409, "PLAN_NAME_TAKEN", "A plan with this name already exists for this product.");
    Object.assign(plan, b, { name: (b.name as string).trim(), updated_at: iso() });
    planEvent("PLAN_UPDATED", plan, user, requestId);
    return { status: 200, body: plan };
  });
  for (const [action, status, event] of [["archive", "ARCHIVED", "PLAN_ARCHIVED"], ["restore", "ACTIVE", "PLAN_RESTORED"]] as const) {
    route("POST", `/plans/:id/${action}`, ["ADMIN"], ({ user, params, requestId }) => {
      const plan = state.plans.find((x) => x.id === params[0]);
      if (!plan) throw notFound("Plan");
      if (plan.status !== status) {
        plan.status = status;
        plan.updated_at = iso();
        planEvent(event, plan, user, requestId);
      }
      return { status: 200, body: plan };
    });
  }

  // ---- client details (02 section 9, 04 section 8): masked everywhere, reveal is explicit ----------------------
  const norm = { email: (v: string) => v.trim().toLowerCase(), phone: (v: string) => v.replace(/[\s-]/g, "").replace(/^(\+?91|0)(?=\d{10}$)/, ""), pan: (v: string) => v.trim().toUpperCase() };
  const masked = (userId: string): Profile => {
    const p = state.profiles.get(userId) as ProfileInput & { created_at: string; updated_at: string };
    return {
      user_id: userId, full_name: MASK.name(p.full_name), date_of_birth: MASK.dob(p.date_of_birth), phone: MASK.phone(p.phone), email: MASK.email(p.email),
      pan: p.pan ? MASK.pan(p.pan) : null, aadhaar_last4: p.aadhaar_last4 ? MASK.aadhaar(p.aadhaar_last4) : null, address: MASK.address(p.address),
      created_at: p.created_at, updated_at: p.updated_at,
    };
  };
  route("GET", "/profile", ["CLIENT"], ({ user }) => {
    if (!state.profiles.has(user.id)) throw notFound("Profile");
    return { status: 200, body: masked(user.id) };
  });
  route("PUT", "/profile", ["CLIENT"], ({ user, body, requestId }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    const keys = ["full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address"];
    for (const k of Object.keys(b)) if (!keys.includes(k)) issues.push({ field: k, issue: "unknown field" });
    for (const k of keys) if (!(k in b)) issues.push({ field: k, issue: "required" });
    if (!issues.length) {
      if (typeof b.full_name !== "string" || b.full_name.trim().length < 2 || b.full_name.length > 100) issues.push({ field: "full_name", issue: "must be 2..100 characters" });
      if (typeof b.date_of_birth !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.date_of_birth)) issues.push({ field: "date_of_birth", issue: "must be YYYY-MM-DD" });
      if (typeof b.phone !== "string" || !/^[6-9]\d{9}$/.test(b.phone)) issues.push({ field: "phone", issue: "must be a 10-digit mobile number" });
      if (typeof b.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) issues.push({ field: "email", issue: "must be a valid email address" });
      if (b.pan !== null && (typeof b.pan !== "string" || !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(b.pan))) issues.push({ field: "pan", issue: "must match AAAAA9999A" });
      if (b.aadhaar_last4 !== null && (typeof b.aadhaar_last4 !== "string" || !/^\d{4}$/.test(b.aadhaar_last4))) issues.push({ field: "aadhaar_last4", issue: "must be exactly the last 4 digits" });
      const a = b.address as Record<string, unknown> | undefined;
      if (!a || typeof a !== "object") issues.push({ field: "address", issue: "required" });
      else {
        if (typeof a.line1 !== "string" || a.line1.length < 3) issues.push({ field: "address.line1", issue: "must be 3..120 characters" });
        if (typeof a.city !== "string" || a.city.length < 2) issues.push({ field: "address.city", issue: "must be 2..60 characters" });
        if (typeof a.state !== "string" || a.state.length < 2) issues.push({ field: "address.state", issue: "must be 2..60 characters" });
        if (typeof a.pincode !== "string" || !/^[1-9]\d{5}$/.test(a.pincode)) issues.push({ field: "address.pincode", issue: "must be a 6-digit PIN code" });
      }
    }
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const existing = state.profiles.get(user.id) as { created_at: string } | undefined;
    state.profiles.set(user.id, { ...(b as unknown as ProfileInput), created_at: existing?.created_at ?? iso(), updated_at: iso() } as never);
    emit(existing ? "PROFILE_UPDATED" : "PROFILE_CREATED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, existing ? "Client details updated" : "Client details created", {}, undefined, requestId);
    return { status: existing ? 200 : 201, body: masked(user.id) };
  });
  route("POST", "/profile/reveal", ["CLIENT"], ({ user, body, requestId }) => {
    const b = object(body);
    const all = ["full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address"];
    const fields = b.fields;
    if (!Array.isArray(fields) || fields.length < 1 || fields.length > 7 || new Set(fields).size !== fields.length || fields.some((f) => !all.includes(f as string))) {
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "fields", issue: "1..7 unique profile fields" }]);
    }
    const p = state.profiles.get(user.id) as unknown as Record<string, unknown> | undefined;
    if (!p) throw notFound("Profile");
    emit("PROFILE_REVEALED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, "Client details revealed", { fields }, undefined, requestId);
    return { status: 200, body: { values: Object.fromEntries((fields as string[]).map((f) => [f, p[f]])) } };
  });
  route("GET", "/profile/search", ["CLIENT"], ({ user, query }) => {
    const q = (query.get("q") ?? "").trim().toLowerCase();
    if (q.length < 2 || q.length > 60) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "q", issue: "must be 2..60 characters" }]);
    const p = state.profiles.get(user.id) as unknown as ProfileInput | undefined;
    if (!p) throw notFound("Profile");
    const m = masked(user.id);
    const a = p.address;
    const fields: [string, string, string, string][] = [
      ["full_name", "Full name", p.full_name, m.full_name], ["date_of_birth", "Date of birth", p.date_of_birth, m.date_of_birth], ["phone", "Mobile number", p.phone, m.phone],
      ["email", "Email", p.email, m.email], ["pan", "PAN", p.pan ?? "", m.pan ?? ""], ["aadhaar_last4", "Aadhaar", p.aadhaar_last4 ?? "", m.aadhaar_last4 ?? ""],
      ["address", "Address", `${a.line1} ${a.city} ${a.state} ${a.pincode}`, `${m.address.line1}, ${m.address.city}, ${m.address.state} ${m.address.pincode}`],
    ];
    const items = fields.filter(([, label, value]) => value && (value.toLowerCase().includes(q) || label.toLowerCase().includes(q))).map(([field, label, , value]) => ({ field, label, value }));
    return { status: 200, body: { items } };
  });
  route("GET", "/profile/customers", ["ADMIN"], ({ user, query, requestId }) => {
    const keys = ["email", "phone", "pan"].filter((k) => query.has(k));
    if (keys.length !== 1) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "query", issue: "give exactly one of email, phone, pan" }]);
    const by = keys[0] as "email" | "phone" | "pan";
    const wanted = norm[by](query.get(by) as string);
    const hit = [...state.profiles.entries()].find(([, p]) => norm[by]((p as unknown as Record<string, string | null>)[by] ?? "") === wanted);
    emit("PROFILE_LOOKUP", { id: user.id, role: user.role }, { type: "USER", id: hit?.[0] ?? null }, "Customer lookup", { by, found: Boolean(hit) }, undefined, requestId);
    return { status: 200, body: { items: hit ? [(({ user_id, full_name, email, phone, updated_at }) => ({ user_id, full_name, email, phone, updated_at }))(masked(hit[0]))] : [] } };
  });

  // RAG assistant (02 section 8): same scope rules as 04 section 6.2, with a plain keyword matcher instead of retrieval
  route("POST", "/rag/query", ANY, ({ user, body }) => {
    const b = object(body);
    const q = typeof b.question === "string" ? b.question.trim() : "";
    const { text: cleanQuestion, kinds: pii } = redactQuestion(q);
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (k !== "question" && k !== "policy_plan_id") issues.push({ field: k, issue: "unknown field" });
    if (q.length < 3 || q.length > 500) issues.push({ field: "question", issue: "must be 3..500 characters" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const allowed = state.ragDocs.filter(
      (d) =>
        d.effective_date <= today() &&
        (user.role === "ADMIN" || d.visibility_role === "PUBLIC" || (d.visibility_role === "OWNER" && d.owner_user_id === user.id)) &&
        (!b.policy_plan_id || d.policy_plan_id === null || d.policy_plan_id === b.policy_plan_id),
    );
    const queryId = newId();
    const words = cleanQuestion.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 3) ?? [];
    const hit = allowed.find((d) => words.some((w) => d.content.toLowerCase().includes(w)));
    let out: RagAnswer;
    if (allowed.length === 0) {
      out = { query_id: queryId, status: "ESCALATED", answer: null, citations: [], confidence: 0, escalation_reason: "NO_ALLOWED_CONTEXT", generator: null, pii_removed: pii };
    } else if (!hit) {
      out = { query_id: queryId, status: "ESCALATED", answer: null, citations: [], confidence: 0.012, escalation_reason: "LOW_CONFIDENCE", generator: null, pii_removed: pii };
    } else {
      const sentence = hit.content.split(/(?<=[.!?])\s+|\n+/).find((s) => words.some((w) => s.toLowerCase().includes(w))) ?? hit.content;
      out = {
        query_id: queryId, status: "ANSWERED", answer: sentence.trim(), confidence: 0.874, escalation_reason: null, generator: "extractive", pii_removed: pii,
        citations: [{ chunk_id: newId(), doc_id: hit.doc_id, title: hit.title, version: hit.version, section: `${hit.title} > 1. Overview` }],
      };
    }
    const escalated = out.status === "ESCALATED";
    emit(
      escalated ? "RAG_QUERY_ESCALATED" : "RAG_QUERY_ANSWERED",
      { id: user.id, role: user.role },
      { type: "USER", id: user.id },
      escalated ? "Assistant escalated a question" : "Assistant answered a question",
      { query_id: out.query_id },
      escalated ? { to: user.id, title: "Question escalated", message: "Your question was passed to a claims officer." } : undefined,
    );
    return { status: 200, body: out };
  });
  route("GET", "/rag/documents", ["ADMIN"], ({ query }) => {
    let items = state.ragDocs;
    if (query.get("doc_type")) items = items.filter((d) => d.doc_type === query.get("doc_type"));
    if (query.get("policy_plan_id")) items = items.filter((d) => d.policy_plan_id === query.get("policy_plan_id"));
    return paged(items.map(({ content: _c, ...d }) => d), query);
  });
  route("POST", "/rag/documents", ["ADMIN"], ({ body }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    const known = ["doc_id", "doc_type", "title", "policy_plan_id", "version", "effective_date", "visibility_role", "owner_user_id", "content", "blob_name"];
    for (const k of Object.keys(b)) if (!known.includes(k)) issues.push({ field: k, issue: "unknown field" });
    if (!["POLICY_CLAUSE", "CLAIM_NARRATIVE", "CLAIM_SOP"].includes(b.doc_type as string)) issues.push({ field: "doc_type", issue: "invalid document type" });
    if (typeof b.title !== "string" || b.title.trim().length < 1 || b.title.length > 200) issues.push({ field: "title", issue: "must be 1..200 characters" });
    if (!isInt(b.version) || b.version < 1) issues.push({ field: "version", issue: "must be an integer >= 1" });
    if (typeof b.effective_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.effective_date)) issues.push({ field: "effective_date", issue: "must be YYYY-MM-DD" });
    if (!["PUBLIC", "OWNER", "ADMIN"].includes(b.visibility_role as string)) issues.push({ field: "visibility_role", issue: "invalid visibility" });
    else if ((b.visibility_role === "OWNER") !== (typeof b.owner_user_id === "string")) issues.push({ field: "owner_user_id", issue: "required iff visibility_role is OWNER, otherwise must be null" });
    const fromBlob = typeof b.blob_name === "string";
    if (fromBlob === (b.content !== undefined)) issues.push({ field: "content", issue: "provide exactly one of content or blob_name" });
    else if (!fromBlob && (typeof b.content !== "string" || b.content.length < 20)) issues.push({ field: "content", issue: "must be at least 20 characters" });
    else if (fromBlob && (b.blob_name as string).includes("missing")) issues.push({ field: "blob_name", issue: "not found in the blob container" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const docId = typeof b.doc_id === "string" ? b.doc_id : newId();
    const latest = Math.max(0, ...state.ragDocs.filter((d) => d.doc_id === docId).map((d) => d.version));
    if ((b.version as number) <= latest) {
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "version", issue: `must be greater than the stored version ${latest}` }]);
    }
    const doc = {
      id: newId(), doc_id: docId, doc_type: b.doc_type as RagDocument["doc_type"], title: (b.title as string).trim(),
      policy_plan_id: (b.policy_plan_id as RagDocument["policy_plan_id"]) ?? null, version: b.version as number,
      effective_date: b.effective_date as string, visibility_role: b.visibility_role as RagDocument["visibility_role"],
      owner_user_id: (b.owner_user_id as string | null) ?? null,
      blob_name: (b.blob_name as string | undefined) ?? `documents/${docId}/v${b.version as number}.md`,
      chunk_count: Math.max(1, Math.ceil(((b.content as string | undefined) ?? "pdf text").split(/\s+/).length / 250)), created_at: iso(),
      content: (b.content as string | undefined) ?? `Contents of ${b.blob_name as string}`,
    };
    state.ragDocs.push(doc);
    const { content: _c, ...view } = doc;
    return { status: 201, body: view };
  });
  route("GET", "/audit/events", ["ADMIN"], ({ query }) => {
    let items = state.audit;
    for (const key of ["event_type", "entity_type", "entity_id", "actor_user_id"] as const) {
      const v = query.get(key);
      if (v) items = items.filter((e) => e[key] === v);
    }
    const from = query.get("from");
    const to = query.get("to");
    if (from) items = items.filter((e) => e.created_at >= from);
    if (to) items = items.filter((e) => e.created_at <= to);
    return paged(items, query);
  });
  route("GET", "/audit/events/:id", ["ADMIN"], ({ params }) => {
    const e = state.audit.find((x) => x.id === params[0]);
    if (!e) throw notFound("Audit event");
    return { status: 200, body: e };
  });

  // ---- request pipeline (context/02 section 1: request id -> /internal 404 -> JWT -> role guard -> handler) ---
  const errorResponse = (status: number, code: string, message: string, requestId: string, details?: { field: string; issue: string }[]) =>
    new Response(JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } }), {
      status, headers: { "Content-Type": "application/json", "X-Request-Id": requestId },
    });

  async function handle(input: Request): Promise<Response> {
    const url = new URL(input.url);
    const requestId = input.headers.get("x-request-id") ?? newId();
    const path = url.pathname.replace(/^\/api\/v1/, "") || "/";
    const method = input.method.toUpperCase();
    const auth = input.headers.get("authorization");
    const finish = (res: Response) => {
      log.push({ method, path: path + url.search, status: res.status, auth });
      return res;
    };
    if (url.pathname === "/health") return finish(new Response(JSON.stringify({ service: "gateway", status: "UP", version: "1.0.0", time: iso(), checks: {} }), { status: 200, headers: { "Content-Type": "application/json" } }));
    if (!url.pathname.startsWith("/api/v1/") || path.includes("/internal")) return finish(errorResponse(404, "NOT_FOUND", "Route not found.", requestId));

    const fault = faults.find((f) => f.times > 0 && f.method === method && f.pattern.test(path));
    if (fault) {
      fault.times--;
      return finish(errorResponse(fault.status, fault.code, fault.message, requestId, fault.details));
    }

    const match = routes
      .map((r) => ({ r, m: r.method === method ? r.pattern.exec(path) : null }))
      .find((x) => x.m !== null);
    if (!match || !match.m) return finish(errorResponse(404, "NOT_FOUND", "Route not found.", requestId));
    const { r, m } = match;

    let user: SeedUser | null = null;
    if (r.roles !== "public") {
      user = userFromToken(auth?.startsWith("Bearer ") ? auth.slice(7) : null);
      if (!user) return finish(errorResponse(401, "UNAUTHENTICATED", "Missing or invalid access token.", requestId));
      if (!r.roles.includes(user.role)) return finish(errorResponse(403, "FORBIDDEN", "You do not have permission to perform this action.", requestId));
    }
    let body: unknown = undefined;
    if (method === "POST" || method === "PUT") {
      const text = await input.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          return finish(errorResponse(400, "BAD_REQUEST", "Malformed JSON body.", requestId));
        }
      }
    }
    try {
      const out = r.handler({ user: (user ?? { id: "", email: "", full_name: "", role: "CLIENT" }) as User, params: m.slice(1), query: url.searchParams, body, requestId });
      return finish(new Response(JSON.stringify(out.body), { status: out.status, headers: { "Content-Type": "application/json", "X-Request-Id": requestId } }));
    } catch (e) {
      if (e instanceof HttpError) return finish(errorResponse(e.status, e.code, e.message, requestId, e.details));
      return finish(errorResponse(500, "INTERNAL_ERROR", "Unexpected error.", requestId));
    }
  }

  // ---- test conveniences ----------------------------------------------------------------------------------------
  const gateway = {
    state,
    log,
    flags,
    handle,
    /** Drop-in for global fetch (the SPA's API client). */
    fetch: (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input as string, init)),
    tokenFor: (key: UserKey) => tokenFor(USERS[key]),
    user: (key: UserKey): User => {
      const { password: _pw, ...u } = USERS[key];
      return u;
    },
    /** Make the next `times` matching requests fail with this error (before auth). */
    fail(method: string, pattern: RegExp, status: number, code: string, message: string, times = 1, details?: { field: string; issue: string }[]) {
      faults.push({ method, pattern, status, code, message, times, details });
    },
    advance(ms: number) {
      clockOffset += ms;
    },
    now: clock,
    /** Programmatic API client acting as a seeded user - used to set up state through the same rules the SPA hits. */
    as(key: UserKey) {
      const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
        const res = await handle(
          new Request(`http://localhost:8000/api/v1${path}`, {
            method,
            headers: { Authorization: `Bearer ${tokenFor(USERS[key])}`, "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        );
        const json = await res.json();
        if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
        return json as T;
      };
      return {
        get: <T>(path: string) => call<T>("GET", path),
        post: <T>(path: string, body?: unknown) => call<T>("POST", path, body ?? {}),
        put: <T>(path: string, body?: unknown) => call<T>("PUT", path, body ?? {}),
      };
    },
  };
  return gateway;
}

export type FakeGateway = ReturnType<typeof createFakeGateway>;
