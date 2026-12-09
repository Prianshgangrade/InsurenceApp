// Table-driven route resolution + role guard. Source: context/04 section 5 (RBAC matrix) and the Roles columns of
// context/02 sections 1-6. `/internal/*` routes are absent on purpose: they are never proxied (blocked earlier).
// Order matters: static paths (`stats`, `read-all`) precede `{id}` patterns (02 section 0).
import type { ProxyTarget, Role } from "./types";

export type Target = ProxyTarget | "gateway";
export type Access = "PUBLIC" | readonly Role[];
export type HttpMethod = "GET" | "POST" | "PUT";

export interface RouteDef {
  method: HttpMethod;
  /** Service-local path pattern (public path minus `/api/v1`); `{id}`, `{claim_id}`, `{requirement_code}` ... = exactly
   * one non-empty segment each (the owning service validates its shape). */
  pattern: string;
  target: Target;
  access: Access;
  /** Capability row of the 04 section 5 matrix this route belongs to. */
  capability: string;
  /** A CLIENT request to this route first passes the ban check against Security (call M, 04 section 9). */
  banCheck?: true;
}

const C: readonly Role[] = ["CLIENT"];
const A: readonly Role[] = ["ADMIN"];
const CA: readonly Role[] = ["CLIENT", "ADMIN"];

export const ROUTE_TABLE: readonly RouteDef[] = [
  // Gateway-owned (02 section 1)
  { method: "POST", pattern: "/auth/login", target: "gateway", access: "PUBLIC", capability: "Login" },
  { method: "GET", pattern: "/auth/me", target: "gateway", access: CA, capability: "GET /auth/me" },
  { method: "GET", pattern: "/system/health", target: "gateway", access: A, capability: "GET /system/health" },
  // Policy (02 section 2)
  { method: "POST", pattern: "/quotes", target: "policy", access: C, capability: "Create quote" },
  { method: "GET", pattern: "/quotes", target: "policy", access: CA, capability: "List/read quotes" },
  { method: "GET", pattern: "/quotes/{id}", target: "policy", access: CA, capability: "List/read quotes" },
  { method: "POST", pattern: "/policies", target: "policy", access: C, capability: "Buy policy" },
  { method: "GET", pattern: "/policies", target: "policy", access: CA, capability: "List/read policies" },
  { method: "GET", pattern: "/policies/stats", target: "policy", access: A, capability: "GET /policies/stats" },
  { method: "GET", pattern: "/policies/{id}", target: "policy", access: CA, capability: "List/read policies" },
  { method: "POST", pattern: "/policies/{id}/cancel", target: "policy", access: CA, capability: "Cancel policy" },
  // Underwriting (02 section 3)
  { method: "GET", pattern: "/underwriting/assessments", target: "underwriting", access: A, capability: "Assessments" },
  { method: "GET", pattern: "/underwriting/assessments/{id}", target: "underwriting", access: A, capability: "Assessments" },
  // Claims (02 section 4)
  { method: "POST", pattern: "/claims", target: "claims", access: C, capability: "Submit claim", banCheck: true },
  { method: "GET", pattern: "/claims", target: "claims", access: CA, capability: "List/read claims" },
  { method: "GET", pattern: "/claims/stats", target: "claims", access: A, capability: "GET /claims/stats" },
  { method: "GET", pattern: "/claims/{id}", target: "claims", access: CA, capability: "List/read claims" },
  { method: "POST", pattern: "/claims/{id}/review", target: "claims", access: A, capability: "Review/approve/reject claim" },
  { method: "POST", pattern: "/claims/{id}/approve", target: "claims", access: A, capability: "Review/approve/reject claim" },
  { method: "POST", pattern: "/claims/{id}/reject", target: "claims", access: A, capability: "Review/approve/reject claim" },
  { method: "POST", pattern: "/claims/{id}/assessment", target: "claims", access: A, capability: "Claim assessment" },
  // Billing (02 section 5)
  { method: "GET", pattern: "/billing/invoices", target: "billing", access: CA, capability: "List/read invoices" },
  { method: "GET", pattern: "/billing/invoices/{id}", target: "billing", access: CA, capability: "List/read invoices" },
  { method: "POST", pattern: "/billing/invoices/{id}/pay", target: "billing", access: C, capability: "Pay invoice" },
  { method: "GET", pattern: "/billing/payouts", target: "billing", access: CA, capability: "List/read payouts" },
  { method: "GET", pattern: "/billing/payouts/{id}", target: "billing", access: CA, capability: "List/read payouts" },
  { method: "POST", pattern: "/billing/payouts/{id}/disburse", target: "billing", access: A, capability: "Disburse payout" },
  { method: "GET", pattern: "/billing/ledger", target: "billing", access: A, capability: "Ledger/summary" },
  { method: "GET", pattern: "/billing/summary", target: "billing", access: A, capability: "Ledger/summary" },
  // Notify & Audit (02 section 6)
  { method: "GET", pattern: "/notifications", target: "notify", access: CA, capability: "Notifications (own)" },
  { method: "POST", pattern: "/notifications/read-all", target: "notify", access: CA, capability: "Notifications (own)" },
  { method: "POST", pattern: "/notifications/{id}/read", target: "notify", access: CA, capability: "Notifications (own)" },
  { method: "GET", pattern: "/audit/events", target: "notify", access: A, capability: "Audit events" },
  { method: "GET", pattern: "/audit/events/{id}", target: "notify", access: A, capability: "Audit events" },
  // Plan catalog + recommendation (02 section 2.1). Static `recommend` before `{id}` (02 section 0).
  { method: "POST", pattern: "/plans/recommend", target: "policy", access: CA, capability: "Browse plans" },
  { method: "GET", pattern: "/plans", target: "policy", access: CA, capability: "Browse plans" },
  { method: "GET", pattern: "/plans/{id}", target: "policy", access: CA, capability: "Browse plans" },
  { method: "POST", pattern: "/plans", target: "policy", access: A, capability: "Manage plans" },
  { method: "PUT", pattern: "/plans/{id}", target: "policy", access: A, capability: "Manage plans" },
  { method: "POST", pattern: "/plans/{id}/archive", target: "policy", access: A, capability: "Manage plans" },
  { method: "POST", pattern: "/plans/{id}/restore", target: "policy", access: A, capability: "Manage plans" },
  // Client details (02 section 9)
  { method: "GET", pattern: "/profile", target: "profile", access: C, capability: "Own details" },
  { method: "PUT", pattern: "/profile", target: "profile", access: C, capability: "Own details" },
  { method: "POST", pattern: "/profile/reveal", target: "profile", access: C, capability: "Own details" },
  { method: "GET", pattern: "/profile/search", target: "profile", access: C, capability: "Own details" },
  { method: "GET", pattern: "/profile/customers", target: "profile", access: A, capability: "Customer lookup" },
  // RAG assistant (02 section 8)
  { method: "POST", pattern: "/rag/query", target: "rag", access: CA, capability: "Ask the assistant", banCheck: true },
  { method: "POST", pattern: "/rag/documents", target: "rag", access: A, capability: "Knowledge documents" },
  { method: "GET", pattern: "/rag/documents", target: "rag", access: A, capability: "Knowledge documents" },
  // Claim documents and claim assessment (02 section 8.1). The upload is a raw-bytes PUT (proxied untouched).
  { method: "POST", pattern: "/rag/claim-submissions", target: "rag", access: C, capability: "Claim documents: submit", banCheck: true },
  { method: "GET", pattern: "/rag/claim-submissions/{id}", target: "rag", access: CA, capability: "Claim documents: read" },
  { method: "PUT", pattern: "/rag/claim-submissions/{id}/documents/{requirement_code}", target: "rag", access: C, capability: "Claim documents: submit", banCheck: true },
  { method: "GET", pattern: "/rag/claim-submissions/{id}/documents/{requirement_code}/file", target: "rag", access: CA, capability: "Claim documents: read" },
  { method: "GET", pattern: "/rag/claim-assessments/{claim_id}", target: "rag", access: A, capability: "Claim assessment" },
  // Security: prompt-injection incidents and bans (02 section 10, 04 sections 5 and 9). ADMIN only.
  { method: "GET", pattern: "/security/incidents", target: "security", access: A, capability: "Security incidents" },
  { method: "POST", pattern: "/security/incidents/{id}/dismiss", target: "security", access: A, capability: "Security incidents" },
  { method: "GET", pattern: "/security/users", target: "security", access: A, capability: "Security standings" },
  { method: "GET", pattern: "/security/users/{user_id}", target: "security", access: A, capability: "Security standings" },
  { method: "POST", pattern: "/security/users/{user_id}/ban", target: "security", access: A, capability: "Security standings" },
  { method: "POST", pattern: "/security/users/{user_id}/unban", target: "security", access: A, capability: "Security standings" },
  // Agents (02 section 11, 04 section 5). Static `read-all` before `{id}` (02 section 0).
  { method: "POST", pattern: "/agents/assistant/messages", target: "agents", access: C, capability: "Self-service agent", banCheck: true },
  { method: "GET", pattern: "/agents/assistant/conversations", target: "agents", access: C, capability: "Self-service agent" },
  { method: "GET", pattern: "/agents/assistant/conversations/{id}", target: "agents", access: C, capability: "Self-service agent" },
  { method: "GET", pattern: "/agents/updates", target: "agents", access: C, capability: "Agent updates" },
  { method: "POST", pattern: "/agents/updates/read-all", target: "agents", access: C, capability: "Agent updates" },
  { method: "POST", pattern: "/agents/updates/{id}/read", target: "agents", access: C, capability: "Agent updates" },
  { method: "GET", pattern: "/agents/preferences", target: "agents", access: C, capability: "Agent updates" },
  { method: "PUT", pattern: "/agents/preferences", target: "agents", access: C, capability: "Agent updates" },
  { method: "GET", pattern: "/agents/outbox", target: "agents", access: A, capability: "Simulated email outbox" },
  { method: "POST", pattern: "/agents/claim-helper/drafts", target: "agents", access: C, capability: "Claim filing helper", banCheck: true },
  { method: "POST", pattern: "/agents/plan-advisor/advice", target: "agents", access: C, capability: "Plan advisor", banCheck: true },
  { method: "GET", pattern: "/agents/fraud/reports", target: "agents", access: A, capability: "Fraud watch" },
  { method: "GET", pattern: "/agents/fraud/reports/{id}", target: "agents", access: A, capability: "Fraud watch" },
  { method: "POST", pattern: "/agents/fraud/reports/{id}/scan", target: "agents", access: A, capability: "Fraud watch" },
  { method: "GET", pattern: "/agents/copilot", target: "agents", access: A, capability: "Admin copilot" },
  { method: "POST", pattern: "/agents/copilot/run", target: "agents", access: A, capability: "Admin copilot" },
  { method: "GET", pattern: "/agents/copilot/decisions", target: "agents", access: A, capability: "Admin copilot" },
  { method: "GET", pattern: "/agents/security-analyst/suggestions", target: "agents", access: A, capability: "Security analyst" },
];

/** Public path prefix -> owning service (02 section 1). */
export const PREFIX_TO_SERVICE: Readonly<Record<string, ProxyTarget>> = {
  quotes: "policy",
  policies: "policy",
  claims: "claims",
  underwriting: "underwriting",
  billing: "billing",
  notifications: "notify",
  audit: "notify",
  rag: "rag",
  plans: "policy",
  profile: "profile",
  security: "security",
  agents: "agents",
};

const compiled = ROUTE_TABLE.map((r) => ({ def: r, parts: r.pattern.split("/").slice(1) }));

/** First route whose method and pattern match the decoded path segments; null = unknown route (404). */
export function resolveRoute(method: string, segments: readonly string[]): RouteDef | null {
  for (const { def, parts } of compiled) {
    if (def.method !== method || parts.length !== segments.length) continue;
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const s = segments[i];
      if (p.startsWith("{") && p.endsWith("}") ? s.length === 0 : p !== s) {
        ok = false;
        break;
      }
    }
    if (ok) return def;
  }
  return null;
}

export function isRoleAllowed(route: RouteDef, role: Role | undefined): boolean {
  if (route.access === "PUBLIC") return true;
  return role !== undefined && route.access.includes(role);
}
