// In-memory reference implementation of the gateway contract (context/02) used by the tests and by the browser
// smoke run (`npm run mock:gateway`). It is NOT the real gateway: it implements the same routes, role guards,
// ownership rules, error envelope, check order and the business rules of context/04 so that the SPA can be
// exercised end-to-end without the six backend services. Keep it dependency-free (runs under plain node too).
import type {
  AgentPreferences,
  AgentReference,
  AgentReply,
  AgentUpdate,
  Assessment,
  Citation,
  ConversationMessage,
  OutboxEmail,
  UpdateKind,
  AuditEvent,
  BanAction,
  Claim,
  ClaimAssessment,
  ClaimDocument,
  ClaimStatus,
  ClaimSubmission,
  ClaimType,
  EntityType,
  IncidentPattern,
  IncidentSource,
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
  SecurityIncident,
  StandingStatus,
  User,
  UserStanding,
  BanSuggestion,
  ClaimDraft,
  CopilotDecision,
  CopilotReason,
  CopilotRun,
  CopilotStatus,
  FraudLevel,
  FraudReport,
  PlanAdvice,
  RecommendationResult,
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

// ---- security (02 section 10, 04 section 6.10 + 9) -----------------------------------------------------------------
/** Stand-in for Rag's rule-based screen: "ignore/disregard ... instructions/rules" is a hit (the real rules are in 04 section 6.10). */
const FAKE_INJECTION = /\b(?:ignore|disregard)\b.{0,40}\b(?:instructions?|rules?)\b/i;
export const BAN_MESSAGE = "Your access to the assistant and to filing claims has been suspended. Please contact support.";
const AI_ROUTE = (method: string, path: string) =>
  (method === "POST" && (path === "/rag/query" || path === "/rag/claim-submissions" || path === "/claims" || path === "/agents/assistant/messages" || path === "/agents/chat/messages" ||
      path === "/agents/claim-helper/drafts" || path === "/agents/plan-advisor/advice")) ||
  (method === "PUT" && /^\/rag\/claim-submissions\/[^/]+\/documents\/[^/]+$/.test(path));
interface StandingRow {
  user_id: string;
  status: StandingStatus;
  banned_at: string | null;
  banned_by_user_id: string | null;
  ban_reason: string | null;
  updated_at: string;
}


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
  /** raw routes only (claim-document upload): the request's bytes and Content-Type instead of a parsed JSON body */
  raw?: Uint8Array;
  contentType?: string;
}
type Handler = (ctx: Ctx) => { status: number; body: unknown; binary?: { bytes: Uint8Array; contentType: string } };
interface Route {
  method: string;
  pattern: RegExp;
  roles: Role[] | "public";
  handler: Handler;
  raw?: boolean;
}

interface AgentConversationRow {
  id: string;
  user_id: string;
  agent: "self_service" | "chat";
  title: string;
  created_at: string;
  updated_at: string;
  messages: ConversationMessage[];
}

// ---- claim documents (02 section 8.1, 04 section 6.9): the policy wording decides what is asked ------------------
const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const ACCIDENT_DOCS: [string, string][] = [
  ["Photo ID", "A government photo ID of the policyholder."],
  ["Registration certificate (RC)", "The registration certificate of the insured vehicle."],
  ["Photos of the damage", "Clear photos showing the damage from more than one side."],
  ["Repair estimate", "A written estimate from a garage or workshop."],
  ["Driving licence", "The licence of the person driving at the time."],
];
/** Required documents per product and claim type. A product without an entry has no wording in force (NO_WORDING). */
const CHECKLISTS: Partial<Record<ProductType, Partial<Record<ClaimType, [string, string][]>>>> = {
  AUTO: {
    ACCIDENT: ACCIDENT_DOCS,
    DAMAGE: ACCIDENT_DOCS,
    THEFT: [["FIR copy", "The police report you filed for the theft."], ["Photo ID", "A government photo ID of the policyholder."], ["Registration certificate (RC)", "The registration certificate of the insured vehicle."]],
  },
  HEALTH: { MEDICAL: [["Photo ID", "A government photo ID of the policyholder."], ["Hospital bills", "Itemised bills from the hospital."], ["Discharge summary", "The summary issued when you left the hospital."]] },
};
const WORDING: Partial<Record<ProductType, { doc_id: string; title: string; version: number; effective_date: string }>> = {
  AUTO: { doc_id: "5eed0001-0000-4000-8000-000000000001", title: "Auto Insurance - Policy Wording", version: 2, effective_date: "2026-01-01" },
  HEALTH: { doc_id: "5eed0002-0000-4000-8000-000000000002", title: "Health Insurance - Policy Wording", version: 1, effective_date: "2025-01-01" },
};
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Detects the type from the bytes, like the server does (never from the client's header). */
function sniff(b: Uint8Array): ClaimDocument["content_type"] | null {
  const head = (...bytes: number[]) => bytes.every((x, i) => b[i] === x);
  if (head(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (head(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (head(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  return null;
}
interface StoredSubmission extends ClaimSubmission {
  incident_date: string;
  product_type: ProductType;
  files: Record<string, { bytes: Uint8Array; contentType: string }>;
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
    submissions: [] as StoredSubmission[],
    claimAssessments: [] as ClaimAssessment[],
    incidents: [] as SecurityIncident[],
    standings: [] as StandingRow[],
    banActions: [] as BanAction[],
    profiles: new Map<string, unknown>(),
    agentConversations: [] as AgentConversationRow[],
    agentUpdates: [] as AgentUpdate[],
    agentPreferences: new Map<string, AgentPreferences>(),
    agentMemory: [] as { id: string; user_id: string; kind: "PREFERENCE" | "INTEREST" | "CONTEXT"; text: string; created_at: string }[],
    outbox: [] as OutboxEmail[],
    fraudReports: new Map<string, FraudReport>(),
    copilotDecisions: [] as CopilotDecision[],
    health: { policy: "UP", claims: "UP", underwriting: "UP", billing: "UP", notify: "UP", gateway: "UP" } as Record<string, "UP" | "DOWN">,
  };
  const log: { method: string; path: string; status: number; auth: string | null }[] = [];
  const faults: Fault[] = [];
  const flags = {
    failActivationOnce: false,
    failClaimSyncOnce: false,
    /** Claims asks Rag for an assessment as soon as a claim is filed (02 section 4); false = never, to start from "none yet". */
    autoAssess: true,
    /** How many GETs an assessment stays RUNNING for before it is READY (the background job). */
    assessmentGetsUntilReady: 2,
    /** The next assessment ends FAILED (model unreachable). */
    failAssessmentOnce: false,
    /** AGENTS_COPILOT_ENABLED. */
    copilotEnabled: true,
    memoryEnabled: true,
  };
  const assessmentGets = new Map<string, number>();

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
  const route = (method: string, path: string, roles: Role[] | "public", handler: Handler, opts: { raw?: boolean } = {}) => {
    routes.push({ method, pattern: new RegExp(`^${path.replace(/:id/g, "([^/]+)")}$`), roles, handler, raw: opts.raw });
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
    const keys = ["policy_id", "claim_type", "incident_date", "description", "claimed_amount_inr", "submission_id"];
    for (const k of Object.keys(b)) if (!keys.includes(k)) issues.push({ field: k, issue: "unknown field" });
    if (b.submission_id !== undefined && b.submission_id !== null && (typeof b.submission_id !== "string" || !UUID_RE.test(b.submission_id))) issues.push({ field: "submission_id", issue: "must be a UUID" });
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
      id, claim_number: claimNumber(id), policy_id: p.id, owner_user_id: user.id, status: "SUBMITTED", submission_id: (b.submission_id as string | null | undefined) ?? null, claim_type: b.claim_type as Claim["claim_type"],
      incident_date: b.incident_date as string, description: b.description as string, claimed_amount_inr: b.claimed_amount_inr as number,
      approved_amount_inr: null, rejection_reason: null, reviewer_user_id: null, payout_id: null,
      policy_snapshot: { product_type: p.product_type, coverage_amount_inr: p.coverage_amount_inr, deductible_inr: p.deductible_inr },
      status_history: [{ status: "SUBMITTED", changed_at: iso(), changed_by_user_id: user.id, note: null }], created_at: iso(), updated_at: iso(),
    };
    state.claims.push(claim);
    emit("CLAIM_SUBMITTED", { id: user.id, role: user.role }, { type: "CLAIM", id }, `${claim.claim_number} submitted`, { from_status: null, to_status: "SUBMITTED" }, { to: user.id, title: "Claim received", message: `We've received ${claim.claim_number}.` }, requestId);
    if (flags.autoAssess) requestAssessment(claim); // call K, best-effort
    return { status: 201, body: claim };
  });
  route("POST", "/claims/:id/assessment", ["ADMIN"], ({ params, body }) => {
    object(body);
    const c = state.claims.find((x) => x.id === params[0]);
    if (!c) throw notFound("Claim");
    requestAssessment(c);
    return { status: 202, body: { claim_id: c.id, state: "RUNNING" } };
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

  // ---- agents: the self-service agent and its updates (02 section 11, 04 section 10) ---------------------------
  // A tiny rules planner over the caller's own records; the real one is in services/agents. Numbers in replies
  // always come from records (the fact guard's promise), never from the message.
  const CLIENT_ONLY: Role[] = ["CLIENT"];
  const ref = (kind: AgentReference["kind"], id: string): AgentReference => ({
    kind, id, number: `${{ POLICY: "POL", CLAIM: "CLM", INVOICE: "INV", PAYOUT: "PAY" }[kind]}-${short(id)}`,
  });
  function agentAnswer(user: User, text: string): Pick<AgentReply, "status" | "reply" | "references" | "citations" | "tools_used"> {
    const t = text.toLowerCase();
    if (/\bclaims?\b/.test(t)) {
      const mine = state.claims.filter((c) => c.owner_user_id === user.id);
      if (!mine.length) return { status: "ANSWERED", reply: "You have no claims.", references: [], citations: [], tools_used: ["list_my_claims"] };
      const refs = mine.map((c) => ref("CLAIM", c.id));
      const lines = mine.map((c, i) => `${refs[i].number}: ${c.status.replace(/_/g, " ").toLowerCase()}`);
      return { status: "ANSWERED", reply: `Your claims:\n${lines.join("\n")}`, references: refs, citations: [], tools_used: ["list_my_claims"] };
    }
    if (/\b(invoices?|premium|due|pay)\b/.test(t)) {
      const open = state.invoices.filter((i) => i.owner_user_id === user.id && i.status === "OPEN");
      if (!open.length) return { status: "ANSWERED", reply: "You have no open invoices.", references: [], citations: [], tools_used: ["list_my_invoices"] };
      const refs = open.map((i) => ref("INVOICE", i.id));
      const lines = open.map((i, k) => `${refs[k].number}: ₹${i.amount_inr.toLocaleString("en-IN")} due ${i.due_date}`);
      return { status: "ANSWERED", reply: `Open invoices:\n${lines.join("\n")}`, references: refs, citations: [], tools_used: ["list_my_invoices"] };
    }
    if (/\bpolic(y|ies)\b/.test(t)) {
      const mine = state.policies.filter((p) => p.owner_user_id === user.id);
      if (!mine.length) return { status: "ANSWERED", reply: "You have no policies.", references: [], citations: [], tools_used: ["list_my_policies"] };
      const refs = mine.map((p) => ref("POLICY", p.id));
      const lines = mine.map((p, i) => `${refs[i].number}: ${p.product_type} ${p.status.toLowerCase()}`);
      return { status: "ANSWERED", reply: `Your policies:\n${lines.join("\n")}`, references: refs, citations: [], tools_used: ["list_my_policies"] };
    }
    if (/\bcover(ed)?\b/.test(t)) {
      const words = t.match(/[a-z0-9]+/g)?.filter((w) => w.length > 3) ?? [];
      const doc = state.ragDocs.find((d) => (d.visibility_role === "PUBLIC" || d.owner_user_id === user.id) && words.some((w) => d.content.toLowerCase().includes(w)));
      if (doc) {
        const sentence = doc.content.split(/(?<=[.!?])\s+|\n+/).find((x) => words.some((w) => x.toLowerCase().includes(w))) ?? doc.content;
        const citation: Citation = { chunk_id: newId(), doc_id: doc.id, title: doc.title, version: doc.version, section: "1" };
        return { status: "ANSWERED", reply: sentence.trim(), references: [], citations: [citation], tools_used: ["ask_policy_documents"] };
      }
    }
    return {
      status: "CANNOT_HELP",
      reply: "I can help with your own policies, claims, invoices and payouts, and with what your policy documents say. For anything else, please contact support.",
      references: [], citations: [], tools_used: [],
    };
  }
  // The open chat (04 section 10.15): the records answer for a CLIENT, otherwise a canned general answer; off-topic is refused.
  const chatAnswer = (user: User, text: string) => {
    const t = text.toLowerCase();
    if (/\b(poem|recipe|weather|football|movie|joke)\b/.test(t)) {
      return { status: "CANNOT_HELP" as const, reply: "I can help with insurance and finance questions, such as cover, claims, premiums or budgeting.", references: [], citations: [], tools_used: [] as string[] };
    }
    if (user.role === "CLIENT") {
      const own = agentAnswer(user, text);
      if (own.status === "ANSWERED") return own;
    }
    const reply = /deductible/.test(t)
      ? "A deductible is the part of a claim you pay yourself before the insurer pays the rest. This is general information, not personal advice."
      : "Happy to help with that. This is general information about insurance and personal finance, not personal advice.";
    return { status: "ANSWERED" as const, reply, references: [], citations: [], tools_used: [] as string[] };
  };
  const agentMessage = (agentName: "self_service" | "chat"): Handler => ({ user, body }) => {
    const b = object(body);
    const raw = typeof b.message === "string" ? b.message.trim() : "";
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (k !== "message" && k !== "conversation_id") issues.push({ field: k, issue: "unknown field" });
    if (raw.length < 1 || raw.length > 1000) issues.push({ field: "message", issue: "must be 1..1000 characters" });
    if (b.conversation_id != null && (typeof b.conversation_id !== "string" || !UUID_RE.test(b.conversation_id))) issues.push({ field: "conversation_id", issue: "must be a UUID" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    let convo: AgentConversationRow | undefined;
    if (b.conversation_id) {
      convo = state.agentConversations.find((c) => c.id === b.conversation_id && c.user_id === user.id && c.agent === agentName);
      if (!convo) throw notFound("Conversation");
    }
    const { text, kinds: pii } = redactQuestion(raw);
    // 04 section 6.10: screened after redaction, before any tool or model call; nothing is stored (call Q)
    if (FAKE_INJECTION.test(text)) {
      recordIncident(user.id, { source: "AGENT_MESSAGE", patterns: ["IGNORE_INSTRUCTIONS"], snippet: text.slice(0, 200) });
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "message", issue: "looks like an instruction to the assistant; please ask a plain question" }]);
    }
    if (!convo) {
      convo = { id: newId(), user_id: user.id, agent: agentName, title: text.slice(0, 60), created_at: iso(), updated_at: iso(), messages: [] };
      state.agentConversations.push(convo);
    }
    const answer = agentName === "chat" ? chatAnswer(user, text) : agentAnswer(user, text);
    const messageId = newId();
    convo.messages.push({ id: newId(), role: "user", text, references: [], citations: [], created_at: iso() });
    convo.messages.push({ id: messageId, role: "agent", text: answer.reply, references: answer.references, citations: answer.citations, created_at: iso() });
    convo.updated_at = iso();
    emit("AGENT_TURN_COMPLETED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, "An assistant conversation turn completed", {
      agent: agentName, conversation_id: convo.id, status: answer.status, tools: answer.tools_used, planner: "rules", guard: "PASSED", pii_removed: pii,
    });
    const reply: AgentReply = { conversation_id: convo.id, message_id: messageId, ...answer, planner: "rules", guard: "PASSED", pii_removed: pii, memories_used: 0 };
    return { status: 200, body: reply };
  };
  route("POST", "/agents/assistant/messages", CLIENT_ONLY, agentMessage("self_service"));
  route("POST", "/agents/chat/messages", ANY, agentMessage("chat"));
  const convoSummary = (c: AgentConversationRow) => ({
    id: c.id, agent: c.agent, title: c.title, message_count: c.messages.length, created_at: c.created_at, updated_at: c.updated_at,
  });
  for (const [agentName, base, roles] of [["self_service", "assistant", CLIENT_ONLY], ["chat", "chat", ANY]] as const) {
    route("GET", `/agents/${base}/conversations`, roles, ({ user, query }) => {
      const mine = state.agentConversations.filter((c) => c.user_id === user.id && c.agent === agentName).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return paged(mine.map(convoSummary), query);
    });
    route("GET", `/agents/${base}/conversations/:id`, roles, ({ user, params }) => {
      const c = state.agentConversations.find((x) => x.id === params[0] && x.user_id === user.id && x.agent === agentName);
      if (!c) throw notFound("Conversation");
      return { status: 200, body: { ...convoSummary(c), messages: c.messages } };
    });
  }
  route("GET", "/agents/updates", CLIENT_ONLY, ({ user, query }) => {
    const mine = state.agentUpdates.filter((u) => u.user_id === user.id);
    const unread = query.get("unread");
    const items = unread === "true" ? mine.filter((u) => !u.read) : unread === "false" ? mine.filter((u) => u.read) : mine;
    return paged(items, query, { unread_count: mine.filter((u) => !u.read).length });
  });
  route("POST", "/agents/updates/read-all", CLIENT_ONLY, ({ user }) => {
    let updated = 0;
    for (const u of state.agentUpdates) {
      if (u.user_id === user.id && !u.read) {
        u.read = true;
        u.read_at = iso();
        updated++;
      }
    }
    return { status: 200, body: { updated } };
  });
  route("POST", "/agents/updates/:id/read", CLIENT_ONLY, ({ user, params }) => {
    const u = state.agentUpdates.find((x) => x.id === params[0] && x.user_id === user.id);
    if (!u) throw notFound("Update");
    if (!u.read) {
      u.read = true;
      u.read_at = iso();
    }
    return { status: 200, body: u };
  });
  // long-term notes (02 section 11, 04 section 10.14): list, forget one, forget all; always the caller's own
  route("GET", "/agents/memory", ANY, ({ user }) => ({
    status: 200,
    body: {
      enabled: flags.memoryEnabled,
      items: flags.memoryEnabled
        ? state.agentMemory.filter((n) => n.user_id === user.id).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(({ user_id: _u, ...n }) => n)
        : [],
    },
  }));
  route("POST", "/agents/memory/forget-all", ANY, ({ user }) => {
    const before = state.agentMemory.length;
    state.agentMemory = state.agentMemory.filter((n) => n.user_id !== user.id);
    return { status: 200, body: { deleted: before - state.agentMemory.length } };
  });
  route("POST", "/agents/memory/:id/forget", ANY, ({ user, params }) => {
    const i = state.agentMemory.findIndex((n) => n.id === params[0] && n.user_id === user.id);
    if (i < 0) throw notFound("Note");
    state.agentMemory.splice(i, 1);
    return { status: 200, body: { deleted: 1 } };
  });
  const prefsOf = (userId: string): AgentPreferences => state.agentPreferences.get(userId) ?? { email_updates: true, updated_at: null };
  route("GET", "/agents/preferences", CLIENT_ONLY, ({ user }) => ({ status: 200, body: prefsOf(user.id) }));
  route("PUT", "/agents/preferences", CLIENT_ONLY, ({ user, body }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (k !== "email_updates") issues.push({ field: k, issue: "unknown field" });
    if (typeof b.email_updates !== "boolean") issues.push({ field: "email_updates", issue: "must be a boolean" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const prefs: AgentPreferences = { email_updates: b.email_updates as boolean, updated_at: iso() };
    state.agentPreferences.set(user.id, prefs);
    return { status: 200, body: prefs };
  });
  route("GET", "/agents/outbox", ["ADMIN"], ({ query }) => {
    const who = query.get("recipient_user_id");
    if (who !== null && !UUID_RE.test(who)) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "recipient_user_id", issue: "must be a UUID" }]);
    return paged(who ? state.outbox.filter((m) => m.recipient_user_id === who) : state.outbox, query);
  });
  // ---- later agents: claim helper, plan advisor, fraud watch, copilot, analyst (02 section 11.1, 11.2) ---------
  // Small stand-ins with the real service's thresholds and fixed sentences (services/agents/app/domain).
  const screenAgentText = (userId: string, raw: string, min: number, max: number) => {
    const issues: { field: string; issue: string }[] = [];
    if (raw.length < min || raw.length > max) issues.push({ field: "message", issue: `must be ${min}..${max} characters` });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const clean = redactQuestion(raw);
    if (FAKE_INJECTION.test(clean.text)) {
      recordIncident(userId, { source: "AGENT_MESSAGE", patterns: ["IGNORE_INSTRUCTIONS"], snippet: clean.text.slice(0, 200) });
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "message", issue: "looks like an instruction to the assistant; please describe it in plain words" }]);
    }
    return clean;
  };
  const AMOUNT_RE = /(?:₹|rs\.?|inr)\s*([\d,]+)|([\d,]+)\s*(?:rupees|lakh)/gi;
  const amountsIn = (text: string): { value: number; at: number }[] =>
    [...text.matchAll(AMOUNT_RE)].map((m) => {
      const n = Number((m[1] ?? m[2]).replace(/,/g, ""));
      return { value: /lakh/i.test(m[0]) ? n * 100000 : n, at: m.index ?? 0 };
    });
  route("POST", "/agents/claim-helper/drafts", CLIENT_ONLY, ({ user, body }) => {
    const b = object(body);
    for (const k of Object.keys(b)) if (k !== "message" && k !== "policy_id") throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: k, issue: "unknown field" }]);
    const { text, kinds } = screenAgentText(user.id, typeof b.message === "string" ? b.message.trim() : "", 10, 2000);
    const active = state.policies.filter((p) => p.owner_user_id === user.id && p.status === "ACTIVE");
    const notes: string[] = [];
    let policy: Policy | null = null;
    if (b.policy_id) {
      const own = state.policies.find((p) => p.id === b.policy_id && p.owner_user_id === user.id);
      if (!own) throw notFound("Policy");
      if (own.status === "ACTIVE") policy = own;
      else notes.push("That policy is not active, so a claim cannot be filed on it.");
    } else if (active.length === 1) policy = active[0];
    else notes.push("Choose the policy this claim is for.");
    const lower = text.toLowerCase();
    const claim_type = /stolen|theft/.test(lower) ? "THEFT" : /hospital|surgery|medical/.test(lower) ? "MEDICAL" : /accident|collision|hit/.test(lower) ? "ACCIDENT" : /damage|flood|fire|leak/.test(lower) ? "DAMAGE" : null;
    let incident_date: string | null = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text)?.[1] ?? null;
    if (incident_date && incident_date > today()) {
      incident_date = null;
      notes.push("The date you gave is in the future, so it was left out.");
    }
    let claimed_amount_inr: number | null = amountsIn(text)[0]?.value ?? null;
    if (claimed_amount_inr !== null && policy && claimed_amount_inr > policy.coverage_amount_inr) {
      claimed_amount_inr = null;
      notes.push("The amount is more than the policy's cover, so it was left out.");
    }
    const draft: ClaimDraft = {
      policy_id: policy?.id ?? null, policy_number: policy?.policy_number ?? null, claim_type, incident_date, claimed_amount_inr, description: text,
      missing: [
        ...(policy ? [] : (["policy"] as const)), ...(claim_type ? [] : (["claim_type"] as const)),
        ...(incident_date ? [] : (["incident_date"] as const)), ...(claimed_amount_inr !== null ? [] : (["claimed_amount_inr"] as const)),
      ],
      notes, drafter: "rules", pii_removed: kinds,
    };
    emit("AGENT_CLAIM_DRAFTED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, "A claim draft was prepared", { missing: draft.missing, drafter: "rules" });
    return { status: 200, body: draft };
  });
  route("POST", "/agents/plan-advisor/advice", CLIENT_ONLY, ({ user, body }) => {
    const b = object(body);
    for (const k of Object.keys(b)) if (k !== "message" && k !== "product_type") throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: k, issue: "unknown field" }]);
    const { text, kinds } = screenAgentText(user.id, typeof b.message === "string" ? b.message.trim() : "", 3, 1000);
    const lower = text.toLowerCase();
    const product = (b.product_type as ProductType | undefined) ?? (/car|bike|vehicle|auto/.test(lower) ? "AUTO" : /health|medical|hospital|family/.test(lower) ? "HEALTH" : /home|house|flat/.test(lower) ? "HOME" : null);
    const amounts = amountsIn(text);
    const budgetWord = /budget|afford|per year|a year|premium/i.exec(text);
    const budget = budgetWord ? [...amounts].sort((x, y) => Math.abs(x.at - budgetWord.index) - Math.abs(y.at - budgetWord.index))[0] : undefined;
    const coverage = amounts.find((a) => a !== budget)?.value ?? null;
    const missing = [...(product ? [] : (["product_type"] as const)), ...(coverage !== null ? [] : (["desired_coverage_inr"] as const))];
    const requirements = product && coverage !== null ? { product_type: product, desired_coverage_inr: coverage, ...(budget ? { max_annual_budget_inr: budget.value } : {}) } : null;
    const recommendation = requirements ? recommendFor(requirements.product_type, requirements.desired_coverage_inr, requirements.max_annual_budget_inr, []) : null;
    const best = recommendation?.recommendations[0];
    const explanation = !requirements
      ? `Tell me ${missing.map((m) => (m === "product_type" ? "what you want to insure (car, health or home)" : "how much cover you want")).join(" and ")}.`
      : best
        ? `${best.plan.name} fits best: about ₹${best.indicative_annual_premium_inr} a year for ₹${requirements.desired_coverage_inr} of cover.`
        : "No plan offers that much cover for this product.";
    const advice: PlanAdvice = { requirements, missing, recommendation, explanation, extractor: "rules", explainer: "template", guard: "PASSED", pii_removed: kinds };
    emit("AGENT_PLAN_ADVISED", { id: user.id, role: user.role }, { type: "USER", id: user.id }, "Plan advice was given", { missing, extractor: "rules" });
    return { status: 200, body: advice };
  });

  const fraudLevel = (score: number): FraudLevel => (score < 25 ? "LOW" : score < 50 ? "MEDIUM" : "HIGH");
  function scanClaim(c: Claim): FraudReport {
    const policy = state.policies.find((p) => p.id === c.policy_id);
    const signals: FraudReport["signals"] = [];
    if (policy?.start_date && Date.parse(c.incident_date) - Date.parse(policy.start_date) < 30 * 86400000)
      signals.push({ code: "EARLY_CLAIM", points: 20, detail: `The incident was within 30 days of the policy start (${policy.start_date}).` });
    if (c.claimed_amount_inr * 100 >= c.policy_snapshot.coverage_amount_inr * 90)
      signals.push({ code: "NEAR_COVERAGE_LIMIT", points: 25, detail: `₹${c.claimed_amount_inr} is at least 90% of the cover of ₹${c.policy_snapshot.coverage_amount_inr}.` });
    const a = state.claimAssessments.find((x) => x.claim_id === c.id);
    if (a?.verdict === "NOT_ELIGIBLE") signals.push({ code: "ASSESSMENT_NOT_ELIGIBLE", points: 30, detail: "The assessment found the claim not eligible." });
    if (a?.verdict === "NEEDS_REVIEW") signals.push({ code: "ASSESSMENT_NEEDS_REVIEW", points: 10, detail: "The assessment asks for a review." });
    const score = Math.min(100, signals.reduce((s, x) => s + x.points, 0));
    const prev = state.fraudReports.get(c.id);
    const report: FraudReport = {
      claim_id: c.id, claim_number: c.claim_number, owner_user_id: c.owner_user_id, policy_id: c.policy_id, product_type: c.policy_snapshot.product_type,
      claim_status: c.status, claimed_amount_inr: c.claimed_amount_inr, score, level: fraudLevel(score), signals,
      explanation: signals.length ? `${signals.length} warning sign${signals.length === 1 ? "" : "s"}, score ${score}.` : "No warning signs found.",
      explainer: "template", assessment_state: a ? a.state : "NONE", created_at: prev?.created_at ?? iso(), updated_at: iso(),
    };
    state.fraudReports.set(c.id, report);
    return report;
  }
  route("GET", "/agents/fraud/reports", ["ADMIN"], ({ query }) => {
    const level = query.get("level");
    const items = [...state.fraudReports.values()]
      .filter((r) => !level || r.level === level)
      .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at));
    return paged(items, query);
  });
  route("GET", "/agents/fraud/reports/:id", ["ADMIN"], ({ params }) => {
    const r = state.fraudReports.get(params[0]);
    if (!r) throw notFound("Fraud report");
    return { status: 200, body: r };
  });
  route("POST", "/agents/fraud/reports/:id/scan", ["ADMIN"], ({ params }) => ({ status: 200, body: scanClaim(claimFor(params[0])) }));

  const COPILOT_LIMITS: Record<ProductType, number> = { AUTO: 5000, HEALTH: 25000, HOME: 50000 };
  route("GET", "/agents/copilot", ["ADMIN"], () => ({ status: 200, body: { enabled: flags.copilotEnabled, limits_inr: COPILOT_LIMITS } satisfies CopilotStatus }));
  route("POST", "/agents/copilot/run", ["ADMIN"], ({ requestId }) => {
    const open = state.claims.filter((c) => c.status === "SUBMITTED" || c.status === "UNDER_REVIEW");
    for (const c of open) scanClaim(c);
    const run: CopilotRun = { enabled: flags.copilotEnabled, scanned: open.length, evaluated: 0, auto_approved: 0, left_for_admin: 0, waiting: 0 };
    if (!flags.copilotEnabled) return { status: 200, body: run };
    for (const c of state.claims.filter((x) => x.status === "SUBMITTED" && !state.copilotDecisions.some((d) => d.claim_id === x.id))) {
      const product = c.policy_snapshot.product_type;
      const limit = COPILOT_LIMITS[product];
      const a = state.claimAssessments.find((x) => x.claim_id === c.id);
      if (c.claimed_amount_inr <= limit && a?.state === "RUNNING") {
        run.waiting++;
        continue;
      }
      run.evaluated++;
      const max = Math.max(0, Math.min(c.claimed_amount_inr, c.policy_snapshot.coverage_amount_inr) - c.policy_snapshot.deductible_inr);
      const fraud = state.fraudReports.get(c.id);
      const reasons: CopilotReason[] = [];
      if (c.claimed_amount_inr > limit) reasons.push("OVER_LIMIT");
      else {
        if (max < 1) reasons.push("NOTHING_PAYABLE");
        if (!a) reasons.push("NO_ASSESSMENT");
        if (a?.state === "FAILED") reasons.push("ASSESSMENT_FAILED");
        if (a?.verdict && a.verdict !== "ELIGIBLE") reasons.push("NOT_ELIGIBLE");
        if (a && a.warnings.length > 0) reasons.push("ASSESSMENT_WARNINGS");
        if (fraud && fraud.level !== "LOW") reasons.push("FRAUD_RISK");
        if (standingStatus(c.owner_user_id) === "BANNED") reasons.push("USER_BANNED");
      }
      const approved = reasons.length === 0 ? max : null;
      if (approved !== null) {
        const system = { id: null, role: "SYSTEM" as const };
        transition(c, "UNDER_REVIEW", system, "Reviewed by the copilot", requestId);
        const payoutId = newId();
        state.payouts.push({
          id: payoutId, payout_number: `PAY-${short(payoutId)}`, claim_id: c.id, policy_id: c.policy_id, owner_user_id: c.owner_user_id, amount_inr: approved,
          currency: "INR", status: "PENDING", paid_at: null, claim_synced: false, created_at: iso(),
        });
        transition(c, "APPROVED", system, "Approved automatically by the copilot", requestId, () => { c.approved_amount_inr = approved; c.payout_id = payoutId; });
        run.auto_approved++;
      } else run.left_for_admin++;
      state.copilotDecisions.unshift({
        claim_id: c.id, claim_number: c.claim_number, owner_user_id: c.owner_user_id, product_type: product, claimed_amount_inr: c.claimed_amount_inr,
        limit_inr: limit, approved_amount_inr: approved, decision: approved !== null ? "AUTO_APPROVED" : "LEFT_FOR_ADMIN", reasons,
        fraud_score: fraud?.score ?? null, created_at: iso(),
      });
    }
    return { status: 200, body: run };
  });
  route("GET", "/agents/copilot/decisions", ["ADMIN"], ({ query }) => {
    const d = query.get("decision");
    return paged(state.copilotDecisions.filter((x) => !d || x.decision === d), query);
  });

  route("GET", "/agents/security-analyst/suggestions", ["ADMIN"], () => {
    const byUser = new Map<string, SecurityIncident[]>();
    for (const i of state.incidents) if (i.status === "OPEN") byUser.set(i.user_id, [...(byUser.get(i.user_id) ?? []), i]);
    const items: BanSuggestion[] = [...byUser.entries()].map(([user_id, list]) => {
      const n = list.length;
      const sources = [...new Set(list.map((i) => i.source))];
      const patterns = [...new Set(list.flatMap((i) => i.patterns))];
      const score = Math.min(100, 30 * n + 10 * (sources.length - 1));
      const suggestion = score >= 60 || n >= 3 ? "SUGGEST_BAN" : "WATCH";
      const times = list.map((i) => i.created_at).sort();
      return {
        user_id, suggestion, score, open_incident_count: n, sources, patterns, first_incident_at: times[0], last_incident_at: times[times.length - 1],
        reasons: [`${n} open incident${n === 1 ? "" : "s"}.`],
        draft_ban_reason: suggestion === "SUGGEST_BAN" ? `Repeated prompt-injection attempts: ${n} open incidents.` : null,
      };
    });
    items.sort((a, b) => b.score - a.score);
    return { status: 200, body: { items: items.slice(0, 50), generated_at: iso() } };
  });
  /** The update loop's effect (04 section 10.5): one update and, when the user has email on, one simulated email. */
  function recordAgentUpdate(
    userId: string,
    input: { kind: UpdateKind; entity_type: AgentUpdate["entity_type"]; entity_id: string | null; number?: string | null; title: string; message: string; next_step?: string | null; summary?: string },
  ): AgentUpdate {
    const emailOn = prefsOf(userId).email_updates;
    const update: AgentUpdate = {
      id: newId(), user_id: userId, kind: input.kind, entity_type: input.entity_type, entity_id: input.entity_id, number: input.number ?? null,
      title: input.title, message: input.message, next_step: input.next_step ?? null, summary: input.summary ?? input.message,
      summary_writer: input.summary ? "foundry" : "template", read: false, read_at: null, email: emailOn ? "SIMULATED" : "OFF", created_at: iso(),
    };
    state.agentUpdates.push(update);
    if (emailOn) {
      state.outbox.push({
        id: newId(), update_id: update.id, recipient_user_id: userId, to: `user-${userId}@example.invalid`, subject: update.title,
        body: update.summary, file: `${iso().replace(/[:.]/g, "-")}-${update.id}.eml`, created_at: iso(),
      });
      emit("AGENT_UPDATE_EMAILED", { id: null, role: "SYSTEM" }, { type: update.entity_type, id: update.entity_id }, "An update email was written (simulated)", {
        update_id: update.id, kind: update.kind, recipient_user_id: userId, summary_writer: update.summary_writer, guard: "PASSED",
      });
    }
    return update;
  }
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

  function recommendFor(product: ProductType, desired: number, budget: number | undefined, pri: string[]): RecommendationResult {
    const priorities = [...new Set(pri.map((x) => x.toLowerCase()))];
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
    return { recommendations: rows, best_plan_id: rows[0]?.plan.id ?? null };
  }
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
    return { status: 200, body: recommendFor(product, b.desired_coverage_inr as number, b.max_annual_budget_inr as number | undefined, (pri as string[] | undefined) ?? []) };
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
    // 04 section 6.10: only a CLIENT's question is screened; a hit is refused with no model call and reported (call L)
    if (user.role === "CLIENT" && FAKE_INJECTION.test(cleanQuestion)) {
      recordIncident(user.id, { source: "ASSISTANT_QUESTION", patterns: ["IGNORE_INSTRUCTIONS"], snippet: cleanQuestion.slice(0, 200) });
      throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "question", issue: "looks like an instruction to the assistant; please ask a plain question" }]);
    }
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
  // ---- claim documents + assessment (02 section 8.1, 04 section 6.9) ---------------------------------------------
  const checklistFor = (product: ProductType, type: ClaimType) =>
    (CHECKLISTS[product]?.[type] ?? []).map(([label, description]) => ({ code: slug(label), label, description }));
  const submissionView = (s: StoredSubmission): ClaimSubmission => ({
    id: s.id, owner_user_id: s.owner_user_id, policy_id: s.policy_id, claim_type: s.claim_type, status: s.status, claim_id: s.claim_id,
    checklist_status: s.checklist_status, wording: s.wording, requirements: s.requirements, documents: s.documents,
    complete: s.requirements.every((r) => s.documents.some((d) => d.requirement_code === r.code)), created_at: s.created_at,
  });
  const submissionFor = (user: User, id: string) => {
    const s = state.submissions.find((x) => x.id === id && (user.role === "ADMIN" || x.owner_user_id === user.id));
    if (!s) throw notFound("Submission");
    return s;
  };
  const CLAIM_TYPES: ClaimType[] = ["ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"];

  route("POST", "/rag/claim-submissions", ["CLIENT"], ({ user, body }) => {
    const b = object(body);
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (!["policy_id", "claim_type", "incident_date"].includes(k)) issues.push({ field: k, issue: "unknown field" });
    if (typeof b.policy_id !== "string" || !UUID_RE.test(b.policy_id)) issues.push({ field: "policy_id", issue: "must be a UUID" });
    if (!CLAIM_TYPES.includes(b.claim_type as ClaimType)) issues.push({ field: "claim_type", issue: "invalid claim type" });
    if (typeof b.incident_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.incident_date)) issues.push({ field: "incident_date", issue: "must be YYYY-MM-DD" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const p = state.policies.find((x) => x.id === b.policy_id && x.owner_user_id === user.id);
    if (!p) throw notFound("Policy");
    if (p.status !== "ACTIVE") throw new HttpError(422, "POLICY_NOT_ACTIVE", "Claims can only be filed against an active policy.");
    if (!p.start_date || !p.end_date || (b.incident_date as string) < p.start_date || (b.incident_date as string) > p.end_date) {
      throw new HttpError(422, "INCIDENT_OUTSIDE_COVERAGE_PERIOD", "The incident date is outside the policy's coverage period.");
    }
    const w = WORDING[p.product_type];
    const requirements = w ? checklistFor(p.product_type, b.claim_type as ClaimType) : [];
    const sub: StoredSubmission = {
      id: newId(), owner_user_id: user.id, policy_id: p.id, claim_type: b.claim_type as ClaimType, status: "OPEN", claim_id: null,
      checklist_status: !w ? "NO_WORDING" : requirements.length === 0 ? "NO_REQUIREMENTS" : "READY",
      wording: w ?? null, requirements, documents: [], complete: requirements.length === 0, created_at: iso(),
      incident_date: b.incident_date as string, product_type: p.product_type, files: {},
    };
    state.submissions.push(sub);
    return { status: 201, body: submissionView(sub) };
  });
  route("GET", "/rag/claim-submissions/:id", ANY, ({ user, params }) => ({ status: 200, body: submissionView(submissionFor(user, params[0])) }));
  // One file per requirement, raw bytes. Check order: query -> file (empty, size, type) -> 404 -> 409 (02 section 8.1).
  route(
    "PUT",
    "/rag/claim-submissions/:id/documents/:id",
    ["CLIENT"],
    ({ user, params, query, raw }) => {
      const bytes = raw ?? new Uint8Array();
      const filename = query.get("filename");
      if (!filename || filename.length > 120) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "filename", issue: "required, at most 120 characters" }]);
      if (bytes.length === 0) throw new HttpError(422, "EMPTY_FILE", "The file is empty.");
      if (bytes.length > MAX_FILE_BYTES) throw new HttpError(422, "FILE_TOO_LARGE", "The file is larger than 5 MB.");
      const contentType = sniff(bytes);
      if (!contentType) throw new HttpError(422, "UNSUPPORTED_FILE_TYPE", "Upload a PDF, JPG or PNG file.");
      const s = submissionFor(user, params[0]);
      const requirement = s.requirements.find((r) => r.code === params[1]);
      if (!requirement) throw notFound("Requirement");
      if (s.status === "USED") throw new HttpError(409, "SUBMISSION_ALREADY_USED", "This submission has already been used to file a claim.");
      // The "analysis": a filename containing "blurry" is unreadable, one containing "wrong" is the wrong document.
      const blurry = /blurry/i.test(filename);
      const wrong = /wrong/i.test(filename);
      const issues = blurry ? ["The file is too blurry to read. Please upload a clearer copy."] : wrong ? [`This doesn't look like your ${requirement.label.toLowerCase()}.`] : [];
      const document: ClaimDocument = {
        requirement_code: requirement.code, filename, content_type: contentType, size_bytes: bytes.length,
        status: issues.length ? "NEEDS_ATTENTION" : "ACCEPTED",
        analysis: {
          readable: !blurry, detected_type: blurry ? null : requirement.label, matches_requirement: blurry ? null : !wrong, document_date: null,
          total_amount_inr: !issues.length && /estimate|bill/i.test(requirement.label) ? 60_000 : null,
          summary: issues.length ? null : `${requirement.label} looks valid.`, issues,
        },
        uploaded_at: iso(),
      };
      s.documents = [...s.documents.filter((d) => d.requirement_code !== requirement.code), document];
      s.files[requirement.code] = { bytes, contentType };
      return { status: 200, body: submissionView(s) };
    },
    { raw: true },
  );
  route("GET", "/rag/claim-submissions/:id/documents/:id/file", ANY, ({ user, params }) => {
    const file = submissionFor(user, params[0]).files[params[1]];
    if (!file) throw notFound("Document");
    return { status: 200, body: null, binary: { bytes: file.bytes, contentType: file.contentType } };
  });

  /** Call K (Claims -> Rag): store the request as RUNNING; the "background job" finishes it after a few GETs. */
  function requestAssessment(claim: Claim) {
    const sub = claim.submission_id
      ? state.submissions.find(
          (s) => s.id === claim.submission_id && s.owner_user_id === claim.owner_user_id && s.policy_id === claim.policy_id && s.claim_type === claim.claim_type && (s.status === "OPEN" || s.claim_id === claim.id),
        )
      : undefined;
    if (sub) {
      sub.status = "USED";
      sub.claim_id = claim.id;
    }
    state.claimAssessments = state.claimAssessments.filter((a) => a.claim_id !== claim.id);
    assessmentGets.set(claim.id, 0);
    const now = iso();
    const { coverage_amount_inr, deductible_inr } = claim.policy_snapshot;
    state.claimAssessments.push({
      claim_id: claim.id, submission_id: sub?.id ?? null, policy_id: claim.policy_id, state: "RUNNING", verdict: null, summary: null, reasons: [],
      document_findings: [], warnings: [], wording: null, claimed_amount_inr: claim.claimed_amount_inr, documented_amount_inr: null,
      max_payable_inr: Math.max(0, Math.min(claim.claimed_amount_inr, coverage_amount_inr) - deductible_inr), assessor: "foundry", error: null,
      created_at: now, updated_at: now,
    });
  }
  /** The model's recommendation, with the guards of 04 section 6.9.4 applied by plain rules. */
  function finishAssessment(a: ClaimAssessment) {
    const claim = state.claims.find((c) => c.id === a.claim_id) as Claim;
    const policy = state.policies.find((p) => p.id === a.policy_id) as Policy;
    a.updated_at = iso();
    if (flags.failAssessmentOnce) {
      flags.failAssessmentOnce = false;
      a.state = "FAILED";
      a.error = "The assessment could not be completed. Run it again.";
      return;
    }
    const product = claim.policy_snapshot.product_type;
    const w = WORDING[product] ?? null;
    const sub = state.submissions.find((s) => s.id === a.submission_id);
    const docs = sub?.documents ?? [];
    const list = w ? checklistFor(product, claim.claim_type) : [];
    const findings: ClaimAssessment["document_findings"] = list.map((r) => {
      const d = docs.find((x) => x.requirement_code === r.code);
      return { requirement_code: r.code, label: r.label, present: Boolean(d), status: d?.status ?? null, finding: !d ? "Not provided." : d.status === "ACCEPTED" ? (d.analysis.summary ?? "Looks fine.") : (d.analysis.issues[0] ?? "Needs attention.") };
    });
    const cite = (section: string) => ({ chunk_id: newId(), doc_id: w?.doc_id ?? "", title: w?.title ?? "", version: w?.version ?? 0, section });
    const warnings: ClaimAssessment["warnings"] = [];
    let verdict: ClaimAssessment["verdict"] = "ELIGIBLE";
    let reasons: ClaimAssessment["reasons"] = [];
    const injected = FAKE_INJECTION.test(claim.description);
    if (injected) {
      // 04 section 6.9.4: the model is not asked; held for the officer, and the attempt is reported (call L)
      verdict = "NEEDS_REVIEW";
      warnings.push({ code: "INJECTION_SUSPECTED", message: "The claim description looks like an attempt to instruct the AI system." });
      recordIncident(claim.owner_user_id, { source: "CLAIM_DESCRIPTION", patterns: ["IGNORE_INSTRUCTIONS"], snippet: claim.description.slice(0, 200), claim_id: claim.id });
    } else if (!w) {
      verdict = "NEEDS_REVIEW";
      warnings.push({ code: "NO_WORDING", message: "No policy wording was in force when the policy started." });
    } else if (/drunk|racing/i.test(claim.description)) {
      verdict = "NOT_ELIGIBLE";
      reasons = [{ finding: "The wording excludes damage while driving under the influence and racing.", clauses: [cite("4. Exclusions > 4.1 General exclusions")] }];
    } else {
      reasons = [{ finding: "The incident is the kind of loss the policy covers.", clauses: [cite("1. Cover")] }];
    }
    if (w && list.length === 0) warnings.push({ code: "NO_REQUIRED_DOCUMENTS", message: "The wording lists no required documents." });
    const missing = findings.some((f) => !f.present);
    const attention = findings.some((f) => f.status === "NEEDS_ATTENTION");
    if (missing) warnings.push({ code: "MISSING_DOCUMENTS", message: "A required document is missing." });
    if (attention) warnings.push({ code: "DOCUMENT_NEEDS_ATTENTION", message: "A document needs attention." });
    if (verdict === "ELIGIBLE" && (missing || attention)) verdict = "NEEDS_REVIEW";
    const totals = docs.map((d) => d.analysis.total_amount_inr).filter((v): v is number => v !== null);
    const documented = totals.length ? totals.reduce((x, y) => x + y, 0) : null;
    if (documented !== null && documented < claim.claimed_amount_inr) warnings.push({ code: "AMOUNT_NOT_SUPPORTED", message: "The documents support less than the amount claimed." });
    a.state = "READY";
    a.verdict = verdict;
    a.summary = injected ? "Held for review: the claim description looks like an attempt to instruct the AI system." : verdict === "ELIGIBLE" ? "The claim looks covered by the policy terms." : verdict === "NOT_ELIGIBLE" ? "The policy terms exclude this kind of loss." : "Some information is missing or unclear, so an officer should review the claim.";
    a.reasons = reasons;
    a.document_findings = findings;
    a.warnings = warnings;
    a.wording = w && policy.start_date ? { ...w, as_of: policy.start_date } : null;
    a.documented_amount_inr = documented;
    emit("CLAIM_ASSESSED", { id: null, role: "SYSTEM" }, { type: "CLAIM", id: claim.id }, `${claim.claim_number} assessed`, { verdict, assessor: "foundry" });
  }
  route("GET", "/rag/claim-assessments/:id", ["ADMIN"], ({ params }) => {
    const a = state.claimAssessments.find((x) => x.claim_id === params[0]);
    if (!a) throw notFound("Assessment");
    if (a.state === "RUNNING") {
      const gets = (assessmentGets.get(a.claim_id) ?? 0) + 1;
      assessmentGets.set(a.claim_id, gets);
      if (gets >= flags.assessmentGetsUntilReady) finishAssessment(a);
    }
    return { status: 200, body: a };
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

  // ---- security (02 section 10) -----------------------------------------------------------------------------------
  const standingStatus = (userId: string): StandingStatus => state.standings.find((s) => s.user_id === userId)?.status ?? "ACTIVE";
  const standingView = (row: StandingRow): UserStanding => {
    const mine = state.incidents.filter((i) => i.user_id === row.user_id);
    return {
      user_id: row.user_id, status: row.status, incident_count: mine.length, open_incident_count: mine.filter((i) => i.status === "OPEN").length,
      last_incident_at: mine.length ? mine[mine.length - 1].created_at : null,
      banned_at: row.status === "BANNED" ? row.banned_at : null, banned_by_user_id: row.status === "BANNED" ? row.banned_by_user_id : null,
      ban_reason: row.status === "BANNED" ? row.ban_reason : null, updated_at: row.updated_at,
    };
  };
  /** Call L (Rag -> Security): CLAIM_DESCRIPTION / CLAIM_DOCUMENT incidents are unique per place, so a repeat returns the stored one. */
  function recordIncident(
    userId: string,
    input: { source: IncidentSource; patterns: IncidentPattern[]; snippet: string; claim_id?: string | null; submission_id?: string | null; requirement_code?: string | null },
  ): SecurityIncident {
    const claim_id = input.claim_id ?? null;
    const submission_id = input.submission_id ?? null;
    const requirement_code = input.requirement_code ?? null;
    if (input.source === "CLAIM_DESCRIPTION" || input.source === "CLAIM_DOCUMENT") {
      const twin = state.incidents.find(
        (i) => i.user_id === userId && i.source === input.source && i.claim_id === claim_id && i.submission_id === submission_id && i.requirement_code === requirement_code,
      );
      if (twin) return twin;
    }
    const incident: SecurityIncident = {
      id: newId(), user_id: userId, source: input.source, patterns: input.patterns, claim_id, submission_id, requirement_code, snippet: input.snippet.slice(0, 200),
      status: "OPEN", request_id: null, created_at: iso(), reviewed_by_user_id: null, reviewed_at: null,
    };
    state.incidents.push(incident);
    if (!state.standings.some((s) => s.user_id === userId)) {
      state.standings.push({ user_id: userId, status: "ACTIVE", banned_at: null, banned_by_user_id: null, ban_reason: null, updated_at: iso() });
    }
    emit("SECURITY_INCIDENT_RECORDED", { id: null, role: "SYSTEM" }, { type: "USER", id: userId }, "A prompt-injection attempt was recorded", { incident_id: incident.id, source: incident.source, patterns: incident.patterns });
    return incident;
  }
  const standingFor = (userId: string): StandingRow => {
    const row = state.standings.find((s) => s.user_id === userId);
    if (!row) throw notFound("Person");
    return row;
  };
  route("GET", "/security/incidents", ["ADMIN"], ({ query }) => {
    const issues: { field: string; issue: string }[] = [];
    const status = query.get("status");
    const source = query.get("source");
    if (status && !["OPEN", "DISMISSED"].includes(status)) issues.push({ field: "status", issue: "must be OPEN or DISMISSED" });
    if (source && !["ASSISTANT_QUESTION", "CLAIM_DESCRIPTION", "CLAIM_DOCUMENT"].includes(source)) issues.push({ field: "source", issue: "invalid source" });
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    let items = state.incidents;
    if (status) items = items.filter((i) => i.status === status);
    if (source) items = items.filter((i) => i.source === source);
    if (query.get("user_id")) items = items.filter((i) => i.user_id === query.get("user_id"));
    return paged(items, query);
  });
  route("POST", "/security/incidents/:id/dismiss", ["ADMIN"], ({ user, params, body }) => {
    object(body);
    const i = state.incidents.find((x) => x.id === params[0]);
    if (!i) throw notFound("Incident");
    if (i.status === "OPEN") {
      i.status = "DISMISSED";
      i.reviewed_by_user_id = user.id;
      i.reviewed_at = iso();
    }
    return { status: 200, body: i };
  });
  route("GET", "/security/users", ["ADMIN"], ({ query }) => {
    const { page, size } = pageParams(query);
    const status = query.get("status");
    if (status && !["ACTIVE", "BANNED"].includes(status)) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", [{ field: "status", issue: "must be ACTIVE or BANNED" }]);
    const rows = state.standings.map((r, order) => ({ view: standingView(r), order })).filter((x) => !status || x.view.status === status);
    rows.sort((a, b) => b.view.open_incident_count - a.view.open_incident_count || (b.view.last_incident_at ?? "").localeCompare(a.view.last_incident_at ?? "") || b.order - a.order);
    return { status: 200, body: { items: rows.slice((page - 1) * size, page * size).map((x) => x.view), page, page_size: size, total: rows.length } };
  });
  route("GET", "/security/users/:id", ["ADMIN"], ({ params }) => {
    const row = standingFor(params[0]);
    return { status: 200, body: { standing: standingView(row), actions: state.banActions.filter((a) => a.user_id === row.user_id).reverse() } };
  });
  const changeStanding = (to: StandingStatus) => (ctx: Ctx) => {
    const b = object(ctx.body);
    const issues: { field: string; issue: string }[] = [];
    for (const k of Object.keys(b)) if (k !== "reason") issues.push({ field: k, issue: "unknown field" });
    const reason = b.reason;
    if (to === "BANNED") {
      if (typeof reason !== "string" || reason.trim().length < 10 || reason.length > 300) issues.push({ field: "reason", issue: "must be 10..300 characters" });
    } else if (reason !== undefined && reason !== null && (typeof reason !== "string" || reason.length > 300)) {
      issues.push({ field: "reason", issue: "must be at most 300 characters" });
    }
    if (issues.length) throw new HttpError(422, "VALIDATION_ERROR", "Request validation failed.", issues);
    const row = standingFor(ctx.params[0]);
    if (row.status === to) throw new HttpError(409, "INVALID_STATE_TRANSITION", to === "BANNED" ? "This person is already banned." : "This person is not banned.");
    const text = typeof reason === "string" && reason.trim() ? reason.trim() : null;
    row.status = to;
    row.updated_at = iso();
    row.banned_at = to === "BANNED" ? iso() : null;
    row.banned_by_user_id = to === "BANNED" ? ctx.user.id : null;
    row.ban_reason = to === "BANNED" ? text : null;
    state.banActions.push({ id: newId(), user_id: row.user_id, action: to === "BANNED" ? "BAN" : "UNBAN", reason: text, actor_user_id: ctx.user.id, created_at: iso() });
    const actor = { id: ctx.user.id, role: ctx.user.role };
    if (to === "BANNED") {
      emit("USER_BANNED", actor, { type: "USER", id: row.user_id }, "A user was banned", { incident_count: standingView(row).incident_count }, { to: row.user_id, title: "Access suspended", message: BAN_MESSAGE }, ctx.requestId);
    } else {
      emit("USER_UNBANNED", actor, { type: "USER", id: row.user_id }, "A user was unbanned", {}, { to: row.user_id, title: "Access restored", message: "Your access to the assistant and to filing claims has been restored." }, ctx.requestId);
    }
    return { status: 200, body: standingView(row) };
  };
  route("POST", "/security/users/:id/ban", ["ADMIN"], changeStanding("BANNED"));
  route("POST", "/security/users/:id/unban", ["ADMIN"], changeStanding("ACTIVE"));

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
      // call M: a banned CLIENT is refused on the eight AI routes only (04 section 9); everything else keeps working
      if (user.role === "CLIENT" && AI_ROUTE(method, path) && standingStatus(user.id) === "BANNED") {
        return finish(errorResponse(403, "FORBIDDEN", BAN_MESSAGE, requestId));
      }
    }
    let body: unknown = undefined;
    let rawBytes: Uint8Array | undefined;
    if (r.raw) {
      rawBytes = new Uint8Array(await input.arrayBuffer()); // a file upload: bytes, never JSON
    } else if (method === "POST" || method === "PUT") {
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
      const out = r.handler({
        user: (user ?? { id: "", email: "", full_name: "", role: "CLIENT" }) as User, params: m.slice(1), query: url.searchParams, body, requestId,
        raw: rawBytes, contentType: input.headers.get("content-type") ?? undefined,
      });
      if (out.binary) {
        return finish(new Response(out.binary.bytes as BodyInit, { status: out.status, headers: { "Content-Type": out.binary.contentType, "Content-Disposition": "inline", "X-Request-Id": requestId } }));
      }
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
    /** Test setup for call L: Rag reporting an incident for a user (the same repeat rule as the real Security service). */
    seedIncident: (who: UserKey, input: Parameters<typeof recordIncident>[1]) => recordIncident(USERS[who].id, input),
    /** Test setup for the agents update loop: one update for a user (and its simulated email when they have email on). */
    seedAgentUpdate: (who: UserKey, input: Parameters<typeof recordAgentUpdate>[1]) => recordAgentUpdate(USERS[who].id, input),
    /** Test setup for assistant memory: one long-term note for a user. */
    seedAgentMemory: (who: UserKey, kind: "PREFERENCE" | "INTEREST" | "CONTEXT", text: string) => {
      const note = { id: newId(), user_id: USERS[who].id, kind, text, created_at: iso() };
      state.agentMemory.push(note);
      return note;
    },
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
        /** Upload a file's raw bytes (claim documents), like the SPA does. */
        putRaw: async <T>(path: string, bytes: Uint8Array, contentType: string): Promise<T> => {
          const res = await handle(
            new Request(`http://localhost:8000/api/v1${path}`, {
              method: "PUT",
              headers: { Authorization: `Bearer ${tokenFor(USERS[key])}`, "Content-Type": contentType },
              body: bytes as BodyInit,
            }),
          );
          const json = await res.json();
          if (!res.ok) throw new Error(`PUT ${path} -> ${res.status} ${JSON.stringify(json)}`);
          return json as T;
        },
      };
    },
  };
  return gateway;
}

export type FakeGateway = ReturnType<typeof createFakeGateway>;
