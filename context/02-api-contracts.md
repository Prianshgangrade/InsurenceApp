# 02 — API Contracts

## 0. Conventions
- Public base URL: `http://localhost:8000/api/v1`. **Service-local path = public path minus `/api/v1`** (e.g. public `/api/v1/claims/{id}` is `/claims/{id}` on :8002; Billing's routes literally start `/billing/...`).
- Routes under `/internal/*` are service-to-service only (never proxied). `GET /health` is unauthenticated and not under `/api/v1` (except via gateway `/api/v1/system/health`).
- Register static paths (`/stats`, `/read-all`) before `/{id}` routes.
- Request/response bodies: JSON, `snake_case`, `Content-Type: application/json`. Unknown request fields → 422 `VALIDATION_ERROR`. The only exceptions are the claim-document upload and file download in §8.1 (raw file bytes).
- **Check order** (first failure wins): 401 → 403 (role) → 400 malformed JSON → 422 schema validation → 404 (missing / not owned) → 409 (state) → 422 (business rule) → 502/504 (upstream).
- Query params `page` (default 1, ≥1) and `page_size` (default 20, 1..100); invalid → 422. Default sort `created_at` desc (ledger: `seq` desc).
- "own/all" = CLIENT sees only own rows (`owner_user_id == X-User-Id`, any `owner_user_id` filter is ignored and forced to self); ADMIN sees all.

### 0.1 Shared types (TypeScript notation, authoritative)
```ts
type UUID = string;           // UUIDv4, lowercase, hyphenated
type ISODateTime = string;    // "2026-12-01T10:15:30.123Z"
type ISODate = string;        // "2026-12-01"
type Rupees = number;         // integer >= 0, whole INR rupees (no paise, no floats)
type Role = "CLIENT" | "ADMIN";
type ProductType = "AUTO" | "HEALTH" | "HOME";
type RiskTier = "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH";
type Page<T> = { items: T[]; page: number; page_size: number; total: number };
type ApiError = { error: { code: string; message: string;
                           details?: { field: string; issue: string }[] } };  // details only on VALIDATION_ERROR
interface Health { service: string; status: "UP" | "DOWN"; version: "1.0.0"; time: ISODateTime;
                   checks: Record<string, "UP" | "DOWN"> }
// GET /health -> 200 when UP, 503 when DOWN. checks keys: policy/billing {postgres}, claims/notify {mongo},
// underwriting {redis}, rag {store}, profile {store}, security {store}, agents {store}, gateway {} . Body is NOT wrapped in ApiError.
```

### 0.2 Global error codes
| HTTP | code | when |
|---|---|---|
| 400 | `BAD_REQUEST` | malformed JSON / wrong content type |
| 401 | `UNAUTHENTICATED` | missing / invalid / expired JWT, or missing / wrong `X-Internal-Key` |
| 401 | `INVALID_CREDENTIALS` | login failure only |
| 402 | `PAYMENT_DECLINED` | simulated card decline |
| 403 | `FORBIDDEN` | authenticated but role not allowed |
| 404 | `NOT_FOUND` | unknown route/resource, or CLIENT accessing another user's resource |
| 409 | `INVALID_STATE_TRANSITION` | action not allowed from current status |
| 409 | `QUOTE_ALREADY_USED`, `INVOICE_ALREADY_PAID`, `INVOICE_NOT_PAYABLE`, `PAYOUT_ALREADY_DISBURSED`, `PLAN_NAME_TAKEN`, `SUBMISSION_ALREADY_USED` | see endpoints |
| 422 | `VALIDATION_ERROR` | schema / field validation (with `details`) |
| 422 | `QUOTE_EXPIRED`, `QUOTE_DECLINED`, `POLICY_NOT_ACTIVE`, `INCIDENT_OUTSIDE_COVERAGE_PERIOD`, `CLAIM_EXCEEDS_COVERAGE`, `APPROVED_AMOUNT_EXCEEDS_LIMIT`, `AUTO_APPROVAL_LIMIT_EXCEEDED`, `UNSUPPORTED_FILE_TYPE`, `FILE_TOO_LARGE`, `EMPTY_FILE`, `SUBMISSION_MISMATCH` | business rules, see endpoints |
| 500 | `INTERNAL_ERROR` | unhandled; never leak stack traces |
| 502 | `UPSTREAM_UNAVAILABLE` | peer unreachable / 5xx / unexpected response |
| 504 | `UPSTREAM_TIMEOUT` | peer timed out |

Endpoint tables below list only endpoint-specific errors; 401/400/422 `VALIDATION_ERROR`/500 apply everywhere, 403 wherever Roles excludes the caller, 502/504 wherever a call in `01` §4 is made.

---
## 1. Gateway & Auth (:8000)
Public prefix `/api/v1`. Prefix → service: `/quotes`,`/policies`,`/plans` → Policy · `/claims` → Claims · `/underwriting` → Underwriting · `/billing` → Billing · `/notifications`,`/audit` → Notify · `/rag` → Rag · `/profile` → Profile · `/security` → Security · `/agents` → Agents. Gateway-owned: `/auth/*`, `/system/health`, `/health`.

**Gateway pipeline (in order):** set/propagate `X-Request-Id` → 404 `NOT_FOUND` for any path containing `/internal` → strip inbound `X-User-Id`/`X-User-Role`/`X-Internal-Key` → verify JWT (all routes except `POST /auth/login` and `GET /health`) → role guard per the Roles column in this file → **ban check** (CLIENT only, and only on `POST /rag/query`, `POST /rag/claim-submissions`, `PUT /rag/claim-submissions/{id}/documents/{code}`, `POST /claims`, `POST /agents/assistant/messages`, `POST /agents/claim-helper/drafts` and `POST /agents/plan-advisor/advice`: call M, `GET /internal/users/{X-User-Id}/standing`, 2 s; `BANNED` → 403 `FORBIDDEN` with message `Your access to the assistant and to filing claims has been suspended. Please contact support.`; Security unreachable / timed out / 5xx → logged and the request goes on) → inject `X-User-Id`, `X-User-Role`, `X-Internal-Key` → proxy without parsing/altering the body → return downstream status and body untouched. Unknown path → 404 `NOT_FOUND`.

JWT: HS256, claims `{ sub: UUID, role: Role, email: string, iat, exp }`, lifetime 3600 s.

```ts
interface User { id: UUID; email: string; full_name: string; role: Role }
interface LoginRequest { email: string; password: string }                 // email valid format; password 1..128
interface AuthToken { access_token: string; token_type: "Bearer"; expires_in: 3600; user: User }
interface SystemHealth { status: "UP" | "DEGRADED"; checked_at: ISODateTime;
  services: { name: "gateway"|"policy"|"claims"|"underwriting"|"billing"|"notify";
              port: number; status: "UP" | "DOWN"; latency_ms: number }[] }  // UP iff all UP
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `POST /api/v1/auth/login` | public | `LoginRequest` | 200 `AuthToken` | 401 `INVALID_CREDENTIALS` (same message for unknown email and wrong password) |
| `GET /api/v1/auth/me` | CLIENT, ADMIN | – | 200 `User` | – |
| `GET /api/v1/system/health` | ADMIN | – | 200 `SystemHealth` (always 200) | – |

Login emits `AUTH_LOGIN_SUCCEEDED` / `AUTH_LOGIN_FAILED` to Notify (§7).

---
## 2. Policy (:8001)
```ts
interface RiskAttributesAuto   { vehicle_age_years: number /*int 0..30*/; annual_mileage: number /*int 0..100000*/ }
interface RiskAttributesHealth { smoker: boolean; bmi: number /*10.0..60.0*/ }
interface RiskAttributesHome   { property_age_years: number /*int 0..200*/; flood_zone: boolean }
interface QuoteInput {                       // = POST /quotes body. Exact key set per product; rules in 04 §1.1
  product_type: ProductType;
  applicant_age: number;                     // int 18..99
  prior_claims_count: number;                // int 0..10
  coverage_amount_inr: Rupees;              // product range, 04 §1.1
  deductible_inr: Rupees;                   // 0..20% of coverage
  risk_attributes: RiskAttributesAuto | RiskAttributesHealth | RiskAttributesHome;  // must match product_type
}
interface Quote extends QuoteInput {
  id: UUID; owner_user_id: UUID;
  status: "QUOTED" | "DECLINED" | "CONVERTED" | "EXPIRED";   // EXPIRED derived: stored QUOTED and now >= expires_at
  assessment_id: UUID; risk_score: number; risk_tier: RiskTier;
  decision: "APPROVED" | "DECLINED";
  annual_premium_inr: Rupees | null;        // null iff DECLINED
  currency: "INR"; expires_at: ISODateTime;  // created_at + 24 h
  created_at: ISODateTime;
}
interface Policy {
  id: UUID; policy_number: string; owner_user_id: UUID; quote_id: UUID; product_type: ProductType;
  status: "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED" | "EXPIRED";   // EXPIRED derived: stored ACTIVE and end_date < today(UTC)
  coverage_amount_inr: Rupees; deductible_inr: Rupees; annual_premium_inr: Rupees; currency: "INR";
  risk_score: number; risk_tier: RiskTier;
  start_date: ISODate | null; end_date: ISODate | null;    // null until activated; end = start + 364 days
  invoice_id: UUID; cancelled_at: ISODateTime | null; cancel_reason: string | null;
  created_at: ISODateTime; updated_at: ISODateTime;
}
interface Coverage {                        // internal
  policy_id: UUID; owner_user_id: UUID; product_type: ProductType; status: Policy["status"];
  covered: boolean; reason: null | "POLICY_NOT_ACTIVE" | "INCIDENT_OUTSIDE_COVERAGE_PERIOD";
  coverage_amount_inr: Rupees; deductible_inr: Rupees; start_date: ISODate | null; end_date: ISODate | null;
}
interface PolicyStats { total: number;
  by_status: Record<"PENDING_PAYMENT"|"ACTIVE"|"CANCELLED"|"EXPIRED", number>;
  by_product: Record<ProductType, number>; active_premium_total_inr: Rupees }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `POST /quotes` | CLIENT | `QuoteInput` | 201 `Quote` (also when `DECLINED`) | 422 relayed from Underwriting |
| `GET /quotes` | CLIENT own, ADMIN all | query `status`, `product_type`, `page`, `page_size` | 200 `Page<Quote>` | – |
| `GET /quotes/{id}` | CLIENT own, ADMIN all | – | 200 `Quote` | 404 |
| `POST /policies` | CLIENT | `{ quote_id: UUID }` | 201 `Policy` (`PENDING_PAYMENT`) | 404 quote not found/not own; 409 `QUOTE_ALREADY_USED`; 422 `QUOTE_EXPIRED`, `QUOTE_DECLINED` |
| `GET /policies` | CLIENT own, ADMIN all | query `status`, `product_type`, `owner_user_id` (ADMIN only), `page`, `page_size` | 200 `Page<Policy>` | – |
| `GET /policies/stats` | ADMIN | – | 200 `PolicyStats` | – |
| `GET /policies/{id}` | CLIENT own, ADMIN all | – | 200 `Policy` | 404 |
| `POST /policies/{id}/cancel` | CLIENT own, ADMIN all | `{ reason?: string /*<=500*/ }` | 200 `Policy` | 404; 409 `INVALID_STATE_TRANSITION` (not `PENDING_PAYMENT`/`ACTIVE`), 409 `INVOICE_ALREADY_PAID` (pending policy whose invoice was paid but not yet synced) |
| `GET /internal/policies/{id}/coverage?incident_date=YYYY-MM-DD` | internal | – | 200 `Coverage` | 404; 422 bad date |
| `GET /internal/policies/expiring?end_on_or_before=YYYY-MM-DD` | internal | – | 200 `{ items: { policy_id: UUID; owner_user_id: UUID; product_type: ProductType; end_date: ISODate }[] }` (stored `ACTIVE` policies with `today(UTC) <= end_date <= end_on_or_before`, `end_date` asc, at most 500) | 422 bad / missing date |
| `POST /internal/policies/{id}/activate` | internal | `{ invoice_id: UUID; paid_at: ISODateTime }` | 200 `Policy` (idempotent: already `ACTIVE` with same `invoice_id` → 200, no change, no event) | 404; 409 `INVALID_STATE_TRANSITION` (cancelled); 422 `invoice_id` ≠ policy's invoice |

`POST /policies` sequence: lock quote row → checks (404, 409, 422 expired/declined) → generate policy id → Billing `POST /internal/invoices` → insert policy + mark quote `CONVERTED` in one txn → event `POLICY_CREATED`.
`POST /policies/{id}/cancel` on `PENDING_PAYMENT` calls Billing `POST /internal/invoices/void` first; on `ACTIVE` it calls no one. Emits `POLICY_CANCELLED` (+ notification to owner).
`activate` sets `start_date = date(paid_at, UTC)`, `end_date = start_date + 364 days`, emits `POLICY_ACTIVATED` (+ notification).

### 2.1 Plan catalog and recommendation (Policy)
Plans are what an ADMIN offers under each product (`04` §7). They never replace a quote: the real premium always comes from Underwriting.
```ts
interface PlanInput {                          // POST /plans, PUT /plans/{id} body; unknown fields -> 422
  product_type: ProductType;
  name: string /*3..80; unique per product_type, case-insensitive*/;
  tagline: string /*0..120*/; description: string /*0..1000*/;
  min_coverage_inr: Rupees; max_coverage_inr: Rupees;     // min < max, both inside the product range (04 §1.1)
  indicative_rate_bps: number /*int 10..2000: annual premium as basis points of coverage; 120 = 1.20%*/;
  benefits: string[] /*0..12 items, 3..120 chars each*/; exclusions: string[] /*0..12 items, 3..120 chars each*/;
  tags: string[] /*0..8 unique items, each ^[a-z0-9-]{2,24}$*/;
}
interface Plan extends PlanInput { id: UUID; status: "ACTIVE" | "ARCHIVED"; created_at: ISODateTime; updated_at: ISODateTime }
interface Requirements { product_type: ProductType; desired_coverage_inr: Rupees /*inside the product range*/;
                         max_annual_budget_inr?: Rupees /*>= 1*/; priorities?: string[] /*0..5 tags, ^[a-z0-9-]{2,24}$*/ }
interface Recommendation { plan: Plan; score: number /*0..100*/; indicative_annual_premium_inr: Rupees;
  within_budget: boolean | null; budget_over_pct: number | null; matched_tags: string[];
  score_breakdown: { coverage: number; budget: number; priorities: number; benefits: number } }
interface RecommendationResult { recommendations: Recommendation[] /*best first, at most 5*/; best_plan_id: UUID | null }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /plans` | CLIENT (ACTIVE plans only), ADMIN (all) | query `product_type`, `q`, `tag`, `status` (ADMIN only; ignored for CLIENT), `page`, `page_size` | 200 `Page<Plan>` | – |
| `POST /plans/recommend` | CLIENT, ADMIN | `Requirements` | 200 `RecommendationResult` | 422 |
| `GET /plans/{id}` | CLIENT (ACTIVE only), ADMIN | – | 200 `Plan` | 404 (also an ARCHIVED plan for a CLIENT) |
| `POST /plans` | ADMIN | `PlanInput` | 201 `Plan` (`ACTIVE`) | 409 `PLAN_NAME_TAKEN`; 422 |
| `PUT /plans/{id}` | ADMIN | `PlanInput` | 200 `Plan` (status unchanged) | 404; 409 `PLAN_NAME_TAKEN`; 422 |
| `POST /plans/{id}/archive` | ADMIN | – (empty body or `{}`) | 200 `Plan` (`ARCHIVED`; already archived -> 200) | 404 |
| `POST /plans/{id}/restore` | ADMIN | – | 200 `Plan` (`ACTIVE`; already active -> 200) | 404 |

Register `/plans/recommend` before `/plans/{id}`. Plan changes emit `PLAN_CREATED` / `PLAN_UPDATED` / `PLAN_ARCHIVED` / `PLAN_RESTORED` (§7; only on an actual change, never on an idempotent replay).

---
## 3. Underwriting (:8003)
```ts
interface AssessmentRequest extends QuoteInput { requested_by_user_id: UUID }   // internal only
interface Assessment {
  id: UUID; requested_by_user_id: UUID; input: QuoteInput;
  risk_score: number;                        // 0..100
  risk_tier: RiskTier; decision: "APPROVED" | "DECLINED";
  factors: { code: string; points: number }[];                 // fixed order, 04 §1.2
  annual_premium_inr: Rupees | null;                          // null iff DECLINED
  premium_breakdown: { base_rate_bps: number; tier_multiplier_bps: number;
                       deductible_factor_bps: number } | null; // null iff DECLINED
  created_at: ISODateTime;
}
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `POST /internal/assessments` | internal | `AssessmentRequest` | 201 `Assessment` | 422 `VALIDATION_ERROR` (full rules, 04 §1.1) |
| `GET /underwriting/assessments` | ADMIN | query `decision`, `risk_tier`, `product_type`, `page`, `page_size` | 200 `Page<Assessment>` (newest first; reads at most the 1000 most recent) | – |
| `GET /underwriting/assessments/{id}` | ADMIN | – | 200 `Assessment` | 404 (also when TTL-expired) |

Scoring is deterministic: same input → same output. No other service computes premiums or scores.

---
## 4. Claims (:8002)
```ts
type ClaimStatus = "SUBMITTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "PAID";
type ClaimType = "ACCIDENT" | "THEFT" | "DAMAGE" | "MEDICAL" | "OTHER";
interface CreateClaimRequest { policy_id: UUID; claim_type: ClaimType; incident_date: ISODate /*<= today UTC*/;
                               description: string /*10..2000*/; claimed_amount_inr: Rupees /*>=1*/;
                               submission_id?: UUID | null /*optional: a Rag ClaimSubmission (§8.1) holding the claim's documents*/ }
interface Claim {
  id: UUID; claim_number: string; policy_id: UUID; owner_user_id: UUID; status: ClaimStatus;
  submission_id: UUID | null;                              // the documents submission linked at filing time, else null
  claim_type: ClaimType; incident_date: ISODate; description: string; claimed_amount_inr: Rupees;
  approved_amount_inr: Rupees | null; rejection_reason: string | null;
  reviewer_user_id: UUID | null; payout_id: UUID | null;
  policy_snapshot: { product_type: ProductType; coverage_amount_inr: Rupees; deductible_inr: Rupees };
  status_history: { status: ClaimStatus; changed_at: ISODateTime; changed_by_user_id: UUID | null;
                    note: string | null }[];                 // append-only, first entry = SUBMITTED
  created_at: ISODateTime; updated_at: ISODateTime;
}
interface ClaimStats { total: number; by_status: Record<ClaimStatus, number>;
                       total_claimed_inr: Rupees; total_approved_inr: Rupees; total_paid_inr: Rupees }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `POST /claims` | CLIENT | `CreateClaimRequest` | 201 `Claim` (`SUBMITTED`) | 404 policy not found / not own; 422 `POLICY_NOT_ACTIVE`, `INCIDENT_OUTSIDE_COVERAGE_PERIOD`, `CLAIM_EXCEEDS_COVERAGE` |
| `GET /claims` | CLIENT own, ADMIN all | query `status`, `policy_id`, `owner_user_id` (ADMIN only), `page`, `page_size` | 200 `Page<Claim>` | – |
| `GET /claims/stats` | ADMIN | – | 200 `ClaimStats` | – |
| `GET /claims/{id}` | CLIENT own, ADMIN all | – | 200 `Claim` | 404 |
| `POST /claims/{id}/review` | ADMIN | `{ note?: string /*<=500*/ }` | 200 `Claim` (`UNDER_REVIEW`) | 404; 409 `INVALID_STATE_TRANSITION` |
| `POST /claims/{id}/approve` | ADMIN | `{ approved_amount_inr: Rupees; note?: string }` | 200 `Claim` (`APPROVED`, `payout_id` set) | 404; 409 `INVALID_STATE_TRANSITION`; 422 `APPROVED_AMOUNT_EXCEEDS_LIMIT` |
| `POST /claims/{id}/reject` | ADMIN | `{ reason: string /*10..500*/ }` | 200 `Claim` (`REJECTED`) | 404; 409 `INVALID_STATE_TRANSITION` |
| `POST /claims/{id}/assessment` | ADMIN | `{}` (empty body allowed) | 202 `{ claim_id: UUID; state: "RUNNING" }` (asks Rag to (re)run the claim assessment, §8.1; the result is read from `GET /rag/claim-assessments/{claim_id}`) | 404; 502/504 (Rag, call K) |
| `GET /internal/claims` | internal | query `status`, `owner_user_id`, `limit` (1..200, default 100) | 200 `{ items: Claim[] }` (newest first; call T) | 422 |
| `POST /internal/claims/{id}/auto-approve` | internal (agents only, call U) | `{ approved_amount_inr: Rupees; note: string /*1..500*/ }` | 200 `Claim` (`APPROVED`, `payout_id` set; `status_history` gains `UNDER_REVIEW` and `APPROVED`, both with `changed_by_user_id: null`) | 404; 409 `INVALID_STATE_TRANSITION` (not `SUBMITTED`); 422 `AUTO_APPROVAL_LIMIT_EXCEEDED` (`claimed_amount_inr` above the product's limit, `04` §3.4), `APPROVED_AMOUNT_EXCEEDS_LIMIT`; 502/504 (Billing, call E: the claim stays `UNDER_REVIEW`) |
| `POST /internal/claims/{id}/mark-paid` | internal | `{ payout_id: UUID; paid_at: ISODateTime }` | 200 `Claim` (`PAID`; idempotent if already `PAID` with same `payout_id`: 200, no change, no event) | 404; 409 `INVALID_STATE_TRANSITION` (not `APPROVED`/`PAID`); 422 `payout_id` ≠ claim's |

`POST /claims`: 404 if Policy coverage returns 404 *or* `owner_user_id != X-User-Id`; then `covered=false` → 422 with `reason` as the error code; then `claimed_amount_inr > coverage_amount_inr` → 422 `CLAIM_EXCEEDS_COVERAGE`. Stores `policy_snapshot` from the coverage response.
`approve` order: transition check (409) → amount check vs `max_payable` (422, 04 §3.2) → Billing `POST /internal/payouts` (FAIL-FAST) → compare-and-set `UNDER_REVIEW → APPROVED` storing `approved_amount_inr`, `payout_id`, `reviewer_user_id`.
Every transition appends to `status_history` and emits its event (§7).
Claim documents (§8.1): `submission_id` is stored as given and never validated by Claims. After the claim is stored and `CLAIM_SUBMITTED` emitted, Claims asks Rag for an assessment (call K, `POST /internal/claim-assessments` with the claim facts and `max_payable_inr` from `04` §3.2): BEST-EFFORT on `POST /claims` (a failure is logged and the claim is still returned `201`), surfaced as 502/504 on `POST /claims/{id}/assessment`. The assessment is a recommendation for the ADMIN; it never changes a claim's status and is not part of the `Claim` body.

---
## 5. Billing & Payouts (:8004)
```ts
interface Invoice { id: UUID; invoice_number: string; policy_id: UUID; owner_user_id: UUID;
  amount_inr: Rupees; currency: "INR"; status: "OPEN" | "PAID" | "VOID";
  due_date: ISODate;                         // created date + 14 days; informational, not enforced
  paid_at: ISODateTime | null; policy_synced: boolean; created_at: ISODateTime }
interface Payment { id: UUID; invoice_id: UUID; amount_inr: Rupees; status: "SUCCEEDED" | "FAILED";
  failure_code: string | null; created_at: ISODateTime }
interface PayInvoiceRequest { payment_method: { type: "CARD"; token: string /* ^tok_[A-Za-z0-9_]+$ */ } }
interface PayInvoiceResponse { invoice: Invoice; payment: Payment }
interface Payout { id: UUID; payout_number: string; claim_id: UUID; policy_id: UUID; owner_user_id: UUID;
  amount_inr: Rupees; currency: "INR"; status: "PENDING" | "PAID"; paid_at: ISODateTime | null;
  claim_synced: boolean; created_at: ISODateTime }
interface LedgerEntry { id: UUID; seq: number; txn_id: UUID; account: "CASH" | "PREMIUM_REVENUE" | "CLAIMS_EXPENSE";
  direction: "DEBIT" | "CREDIT"; amount_inr: Rupees; ref_type: "INVOICE" | "PAYOUT"; ref_id: UUID;
  created_at: ISODateTime }
interface BillingSummary { premiums_collected_inr: Rupees; claims_paid_inr: Rupees;
  pending_payouts_inr: Rupees; open_invoices_inr: Rupees; net_position_inr: number /* may be negative */ }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `GET /billing/invoices` | CLIENT own, ADMIN all | query `status`, `policy_id`, `page`, `page_size` | 200 `Page<Invoice>` | – |
| `GET /billing/invoices/{id}` | CLIENT own, ADMIN all | – | 200 `Invoice` | 404 |
| `POST /billing/invoices/{id}/pay` | CLIENT own | `PayInvoiceRequest` | 200 `PayInvoiceResponse` | 404; 402 `PAYMENT_DECLINED` (token `tok_declined`); 409 `INVOICE_NOT_PAYABLE` (`VOID`); 409 `INVOICE_ALREADY_PAID` (`PAID` and `policy_synced=true`); 502/504 (payment committed, activation failed) |
| `GET /billing/payouts` | CLIENT own, ADMIN all | query `status`, `claim_id`, `page`, `page_size` | 200 `Page<Payout>` | – |
| `GET /billing/payouts/{id}` | CLIENT own, ADMIN all | – | 200 `Payout` | 404 |
| `POST /billing/payouts/{id}/disburse` | ADMIN | – (empty body or `{}`) | 200 `Payout` (`PAID`) | 404; 409 `PAYOUT_ALREADY_DISBURSED` (`PAID` and `claim_synced=true`); 502/504 (disbursed, claim sync failed) |
| `GET /billing/ledger` | ADMIN | query `account`, `ref_type`, `ref_id`, `page`, `page_size` | 200 `Page<LedgerEntry>` | – |
| `GET /billing/summary` | ADMIN | – | 200 `BillingSummary` | – |
| `POST /internal/invoices` | internal | `{ policy_id: UUID; owner_user_id: UUID; amount_inr: Rupees /*>=1*/ }` | 201 `Invoice` (`OPEN`); idempotent on `policy_id` → 200 existing | 422 |
| `POST /internal/invoices/void` | internal | `{ policy_id: UUID }` | 200 `Invoice` (`VOID`; already `VOID` → 200) | 404; 409 `INVOICE_ALREADY_PAID` |
| `GET /internal/invoices/due-soon?due_on_or_before=YYYY-MM-DD` | internal | – | 200 `{ items: { invoice_id: UUID; policy_id: UUID; owner_user_id: UUID; amount_inr: Rupees; due_date: ISODate }[] }` (`OPEN` invoices with `due_date <= due_on_or_before`, `due_date` asc, at most 500) | 422 bad / missing date |
| `POST /internal/payouts` | internal | `{ claim_id: UUID; policy_id: UUID; owner_user_id: UUID; amount_inr: Rupees /*>=1*/ }` | 201 `Payout` (`PENDING`); idempotent on `claim_id` → 200 existing | 422 |

**Pay semantics** (row-locked): `VOID` → 409 `INVOICE_NOT_PAYABLE`. `PAID` + `policy_synced=true` → 409 `INVOICE_ALREADY_PAID`. `PAID` + `policy_synced=false` → skip payment, retry Policy activation, return 200 with the original `SUCCEEDED` payment. `OPEN` + `tok_declined` → record `FAILED` payment (`failure_code: "CARD_DECLINED"`), emit `PAYMENT_FAILED`, 402. `OPEN` + any other valid token → one txn: payment `SUCCEEDED`, invoice `PAID`, 2 ledger rows (04 §4) → then Policy activate → set `policy_synced=true` → 200. Activation failure → 502/504, commit stays.
**Disburse semantics** (row-locked): `PENDING` → one txn: payout `PAID`, 2 ledger rows → Claims mark-paid → `claim_synced=true` → 200. `PAID` + `claim_synced=false` → retry sync only → 200. `PAID` + `claim_synced=true` → 409.
Billing never writes ledger rows outside these two txns; ledger is append-only.

---
## 6. Notify & Audit (:8005)
```ts
type EntityType = "USER" | "QUOTE" | "POLICY" | "CLAIM" | "INVOICE" | "PAYMENT" | "PAYOUT" | "PLAN";
interface EventIn {
  event_type: string;                         // ^[A-Z][A-Z0-9_]{2,63}$ (catalog in §7, not enforced as enum)
  actor_user_id: UUID | null;
  actor_role: "CLIENT" | "ADMIN" | "SYSTEM" | "ANONYMOUS";
  entity_type: EntityType; entity_id: UUID | null;
  summary: string;                            // 1..300
  data: Record<string, unknown>;              // <= 4 KB serialized; never secrets
  recipient_user_id?: UUID | null;
  notification?: { title: string /*1..100*/; message: string /*1..500*/ } | null;
}
interface AuditEvent { id: UUID; event_type: string; actor_user_id: UUID | null;
  actor_role: EventIn["actor_role"]; entity_type: EntityType; entity_id: UUID | null;
  summary: string; data: Record<string, unknown>; request_id: string | null; created_at: ISODateTime }
interface Notification { id: UUID; user_id: UUID; event_type: string; title: string; message: string;
  entity_type: EntityType; entity_id: UUID | null; read: boolean; read_at: ISODateTime | null;
  created_at: ISODateTime }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` | 503 |
| `POST /internal/events` | internal | `EventIn` | 201 `{ audit_event_id: UUID; notification_id: UUID \| null }` | 422 |
| `GET /notifications` | CLIENT, ADMIN (own only) | query `unread` (bool), `page`, `page_size` | 200 `Page<Notification> & { unread_count: number }` | – |
| `POST /notifications/read-all` | CLIENT, ADMIN (own) | – | 200 `{ updated: number }` | – |
| `POST /notifications/{id}/read` | CLIENT, ADMIN (own) | – | 200 `Notification` (idempotent) | 404 (missing or not own) |
| `GET /internal/notifications/feed` | internal | query `after` (a cursor from an earlier answer; omitted = from the start), `limit` (1..200, default 100) | 200 `{ items: FeedItem[]; next_cursor: string \| null }` (notifications in creation order, oldest first; `next_cursor` = cursor of the last item, null when `items` is empty) | 422 (bad cursor / limit) |
| `GET /audit/events` | ADMIN | query `event_type`, `entity_type`, `entity_id`, `actor_user_id`, `from`, `to` (ISODateTime, inclusive), `page`, `page_size` | 200 `Page<AuditEvent>` | – |
| `GET /audit/events/{id}` | ADMIN | – | 200 `AuditEvent` | 404 |

`FeedItem` = `Notification` without `read` / `read_at`. The cursor is opaque to callers (Notify encodes `created_at` + `id`); the feed reads only, it never marks anything read.
`POST /internal/events` always writes one audit event (`request_id` from `X-Request-Id`). It creates a notification **iff** both `recipient_user_id` and `notification` are non-null. No update/delete route exists for audit events (append-only).

---
## 7. Event catalog (emitted via `POST /internal/events`)
| `event_type` | Emitter | `entity_type` (id) | Notification to client |
|---|---|---|---|
| `AUTH_LOGIN_SUCCEEDED` | gateway | USER (user id) | no |
| `AUTH_LOGIN_FAILED` | gateway | USER (null); `data.email`; `actor_role` ANONYMOUS | no |
| `QUOTE_CREATED` | policy | QUOTE | no |
| `POLICY_CREATED` | policy | POLICY | no |
| `POLICY_ACTIVATED` | policy | POLICY | yes |
| `POLICY_CANCELLED` | policy | POLICY | yes (owner) |
| `INVOICE_CREATED` | billing | INVOICE | no |
| `PAYMENT_SUCCEEDED` | billing | PAYMENT | no |
| `PAYMENT_FAILED` | billing | PAYMENT | yes |
| `PAYOUT_CREATED` | billing | PAYOUT | no |
| `PAYOUT_DISBURSED` | billing | PAYOUT | no |
| `CLAIM_SUBMITTED` | claims | CLAIM | yes |
| `CLAIM_UNDER_REVIEW` | claims | CLAIM | yes |
| `CLAIM_APPROVED` | claims | CLAIM | yes |
| `CLAIM_REJECTED` | claims | CLAIM | yes |
| `CLAIM_PAID` | claims | CLAIM | yes |
| `RAG_QUERY_ANSWERED` | rag | USER (asker id) | no |
| `RAG_QUERY_ESCALATED` | rag | USER (asker id) | yes (asker) |
| `PLAN_CREATED` | policy | PLAN | no |
| `PLAN_UPDATED` | policy | PLAN | no |
| `PLAN_ARCHIVED` | policy | PLAN | no |
| `PLAN_RESTORED` | policy | PLAN | no |
| `PROFILE_CREATED` | profile | USER (owner id) | no |
| `PROFILE_UPDATED` | profile | USER (owner id) | no |
| `PROFILE_REVEALED` | profile | USER (owner id) | no |
| `PROFILE_LOOKUP` | profile | USER (found user id, else null) | no |
| `CLAIM_ASSESSED` | rag | CLAIM (claim id) | no (the verdict is for the ADMIN only) |
| `SECURITY_INCIDENT_RECORDED` | security | USER (the user's id); `actor_role` SYSTEM; `data` = `{incident_id, source, patterns}` (no text) | no |
| `USER_BANNED` | security | USER (the banned user's id); actor = the ADMIN; `data` = `{incident_count}` (no reason text) | yes (the user) |
| `USER_UNBANNED` | security | USER (the user's id); actor = the ADMIN; `data` = `{}` | yes (the user) |
| `AGENT_TURN_COMPLETED` | agents | USER (the caller's id); `data` = `{agent, conversation_id, status, tools, planner, guard, pii_removed}` (tool names only; no message text, no tool results) | no |
| `AGENT_CLAIM_DRAFTED` | agents | USER (the caller's id); `data` = `{drafter, missing, pii_removed}` (no text, no values) | no |
| `AGENT_PLAN_ADVISED` | agents | USER (the caller's id); `data` = `{extractor, explainer, guard, product_type, recommendations: number}` | no |
| `AGENT_COPILOT_DECIDED` | agents | CLAIM (claim id); `actor_role` SYSTEM; `data` = `{decision, reasons, approved_amount_inr, limit_inr, fraud_score}` | no (Claims notifies an approval) |
| `AGENT_UPDATE_EMAILED` | agents | the update's entity (`POLICY` / `CLAIM` / `INVOICE` / `PAYMENT`); `actor_role` SYSTEM; `data` = `{update_id, kind, recipient_user_id, summary_writer, guard}` (no text) | no (the email is the message) |

Status-change events include `data.from_status` and `data.to_status`. Emitting service sets `actor_user_id`/`actor_role` from the request headers (`SYSTEM` for internal-triggered changes, e.g. `POLICY_ACTIVATED`, `CLAIM_PAID`).

---
## 8. RAG Assistant (:8006)
Answers questions from policy wordings, claim narratives and claims SOPs. Retrieval is scoped to what the caller may see **before** ranking (`04` §6). Pipeline and rules: `04` §6; store: `03` §7.
```ts
type DocType = "POLICY_CLAUSE" | "CLAIM_NARRATIVE" | "CLAIM_SOP";
type Visibility = "PUBLIC" | "OWNER" | "ADMIN";     // PUBLIC: any signed-in user · OWNER: only owner_user_id (and ADMIN) · ADMIN: ADMIN only
interface DocumentIn {                               // = POST /rag/documents body; unknown fields -> 422
  doc_id?: UUID;                                     // omit = new document; supply an existing doc_id to add a NEW VERSION of it
  doc_type: DocType; title: string /*1..200*/;
  policy_plan_id: ProductType | null;                // null = applies to every plan
  version: number /*int >= 1*/;                      // must be greater than every stored version of doc_id
  effective_date: ISODate;                           // the version is searchable from this date (UTC) on
  visibility_role: Visibility;
  owner_user_id: UUID | null;                        // required iff visibility_role = OWNER, else must be null
  content?: string /*20..200000 chars; plain text or Markdown*/;   // exactly ONE of content / blob_name
  blob_name?: string /*1..500; letters, digits, . _ - / and spaces; no ".."*/;  // a file already in the Azure Blob container (.pdf is parsed, anything else read as UTF-8 text)
}
interface RagDocument { id: UUID; doc_id: UUID; doc_type: DocType; title: string; policy_plan_id: ProductType | null;
  version: number; effective_date: ISODate; visibility_role: Visibility; owner_user_id: UUID | null;
  blob_name: string;                                  // the source file in Blob Storage (inline content is stored as documents/{doc_id}/v{version}.md)
  chunk_count: number; created_at: ISODateTime }      // id = this stored version; doc_id = the logical document
interface RagQuery { question: string /*3..500*/; policy_plan_id?: ProductType | null }   // optional narrowing to one plan
interface Citation { chunk_id: UUID; doc_id: UUID; title: string; version: number; section: string }
interface RagAnswer {
  query_id: UUID;
  status: "ANSWERED" | "ESCALATED";
  answer: string | null;                              // null iff ESCALATED
  citations: Citation[];                              // >= 1 iff ANSWERED; each cites one of the <= 5 chunks used
  confidence: number;                                 // 0..1, 3 decimals: top reranker score
  escalation_reason: null | "LOW_CONFIDENCE" | "NO_ALLOWED_CONTEXT" | "CITATION_UNVERIFIED";
  generator: "extractive" | "foundry" | null;         // null iff ESCALATED
  pii_removed: string[];                              // kinds redacted from the question before use: AADHAAR, PAN, PHONE, EMAIL, CARD (04 §6.8); [] when none
}
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` (`checks: {store}`) | 503 |
| `POST /rag/query` | CLIENT, ADMIN | `RagQuery` | 200 `RagAnswer` (also when `ESCALATED`: escalation is a normal outcome, not an error) | 422 `VALIDATION_ERROR` with `details: [{field: "question", issue: "looks like an instruction to the assistant; please ask a plain question"}]` when a CLIENT's question trips the injection screen (`04` §6.10; no model is called, no `RAG_QUERY_*` event is emitted; an incident is reported, call L); 502/504 (Foundry chat or embedding call unreachable / timed out) |
| `POST /rag/documents` | ADMIN | `DocumentIn` | 201 `RagDocument` | 422 `VALIDATION_ERROR` (incl. `version` not greater than the stored versions, `owner_user_id` rule, neither/both of `content` and `blob_name`, `blob_name` not found or unreadable as text/PDF); 502/504 (Blob Storage or Foundry embedding call unreachable / timed out) |
| `GET /rag/documents` | ADMIN | query `doc_type`, `policy_plan_id`, `page`, `page_size` | 200 `Page<RagDocument>` (newest first) | – |

`POST /rag/query` always emits one event to Notify (call H): `RAG_QUERY_ANSWERED` or `RAG_QUERY_ESCALATED` (§7). `data` = `{query_id, status, confidence, escalation_reason, doc_ids, question}` (question cut to 200 chars). Escalated: also a notification to the asker (title `Question escalated`). The question is PII-redacted first (`04` §6.8); only the redacted text is embedded, sent to Foundry or put in the event.

### 8.1 Claim documents and claim assessment (Rag)
Filing a claim asks for the documents the policy's own wording requires; each document is analysed; a model then **recommends** a verdict from that wording only. The recommendation never changes a claim: review / approve / reject stay ADMIN actions (`04` §3, §6.9). Rules: `04` §6.9; store: `03` §7.
```ts
type DocumentStatus = "ACCEPTED" | "NEEDS_ATTENTION";
interface RequiredDocument { code: string /*slug of the label: a-z 0-9 "-", 1..60, unique within the list*/;
                             label: string /*3..120*/; description: string | null }
interface DocumentAnalysis { readable: boolean; detected_type: string | null; matches_requirement: boolean | null;
  document_date: ISODate | null; total_amount_inr: Rupees | null; summary: string | null /*<=300*/;
  issues: string[] /*client-facing sentences, <= 5*/ }
interface ClaimDocument { requirement_code: string; filename: string /*<=120*/;
  content_type: "application/pdf" | "image/jpeg" | "image/png"; size_bytes: number;
  status: DocumentStatus; analysis: DocumentAnalysis; uploaded_at: ISODateTime }
interface WordingRef { doc_id: UUID; title: string; version: number; effective_date: ISODate }
interface ClaimSubmission {
  id: UUID; owner_user_id: UUID; policy_id: UUID; claim_type: ClaimType;
  status: "OPEN" | "USED"; claim_id: UUID | null;          // USED once a claim has been filed with it
  checklist_status: "READY" | "NO_REQUIREMENTS" | "NO_WORDING";
  wording: WordingRef | null;                              // the version that governs this policy (04 §6.9.1)
  requirements: RequiredDocument[];                        // [] unless READY
  documents: ClaimDocument[];                              // at most one per requirement
  complete: boolean;                                       // every requirement has a document (true when requirements is empty)
  created_at: ISODateTime }
type Verdict = "ELIGIBLE" | "NOT_ELIGIBLE" | "NEEDS_REVIEW";
type WarningCode = "MISSING_DOCUMENTS" | "DOCUMENT_NEEDS_ATTENTION" | "AMOUNT_NOT_SUPPORTED" | "NO_REQUIRED_DOCUMENTS"
                 | "NO_WORDING" | "CITATION_UNVERIFIED" | "NO_MODEL" | "INJECTION_SUSPECTED";
interface ClaimAssessment {                                // ADMIN only
  claim_id: UUID; submission_id: UUID | null; policy_id: UUID;
  state: "RUNNING" | "READY" | "FAILED";
  verdict: Verdict | null;                                 // null unless READY
  summary: string | null;
  reasons: { finding: string; clauses: Citation[] }[];     // every reason cites >= 1 clause of the governing wording
  document_findings: { requirement_code: string; label: string; present: boolean;
                       status: DocumentStatus | null; finding: string }[];
  warnings: { code: WarningCode; message: string }[];
  wording: (WordingRef & { as_of: ISODate }) | null;       // as_of = the policy start date
  claimed_amount_inr: Rupees; documented_amount_inr: Rupees | null;
  max_payable_inr: Rupees;                                 // formula of 04 §3.2 (computed by Claims, never by the model)
  assessor: "foundry" | "none";
  error: string | null;                                    // FAILED only; generic text, never document content
  created_at: ISODateTime; updated_at: ISODateTime }
interface AssessmentRequest {                              // internal, Claims -> Rag
  claim_id: UUID; owner_user_id: UUID; policy_id: UUID; submission_id: UUID | null;
  claim_type: ClaimType; incident_date: ISODate; description: string; claimed_amount_inr: Rupees; max_payable_inr: Rupees }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `POST /rag/claim-submissions` | CLIENT | `{ policy_id: UUID; claim_type: ClaimType; incident_date: ISODate }` | 201 `ClaimSubmission` (`OPEN`, no documents; the checklist is derived from the policy's wording, `04` §6.9.2) | 404 (policy not found / not own); 422 `POLICY_NOT_ACTIVE`, `INCIDENT_OUTSIDE_COVERAGE_PERIOD`; 502/504 (Policy, call J; Foundry when the model derives the checklist) |
| `GET /rag/claim-submissions/{id}` | CLIENT own, ADMIN all | – | 200 `ClaimSubmission` | 404 |
| `PUT /rag/claim-submissions/{id}/documents/{requirement_code}?filename=<name>` | CLIENT own | the raw file bytes; `Content-Type` = the file's type (not JSON) | 200 `ClaimSubmission` (the document stored and analysed; replaces any earlier file for that requirement) | 404 (submission not found / not own, or unknown `requirement_code`); 409 `SUBMISSION_ALREADY_USED`; 422 `VALIDATION_ERROR` (`filename` missing or > 120 chars), `UNSUPPORTED_FILE_TYPE`, `FILE_TOO_LARGE`, `EMPTY_FILE`; 502/504 (Blob Storage unreachable; a failed model analysis is NOT an error: the document comes back `NEEDS_ATTENTION`) |
| `GET /rag/claim-submissions/{id}/documents/{requirement_code}/file` | CLIENT own, ADMIN all | – | 200 the stored bytes (`Content-Type` of the stored file, `Content-Disposition: inline`) | 404; 502/504 (Blob Storage) |
| `GET /rag/claim-assessments/{claim_id}` | ADMIN | – | 200 `ClaimAssessment` | 404 (none yet) |
| `GET /internal/claim-assessments/{claim_id}` | internal (agents, call V) | – | 200 `ClaimAssessment` | 404 (none yet) |
| `POST /internal/claim-assessments` | internal | `AssessmentRequest` | 202 `{ claim_id: UUID; state: "RUNNING" }` (accepted; the assessment runs in the background and is idempotent on `claim_id`: asking again re-runs it) | 422 `VALIDATION_ERROR`, `SUBMISSION_MISMATCH` (the submission does not exist, or has another owner / policy / claim type, or is used by another claim) |

Order of checks on the upload: 401 → 403 → 422 (query, then file: empty, size, type) → 404 → 409. The upload is synchronous and makes at most one model call (8 s timeout, inside the gateway's 10 s budget). The assessment is not: it runs after the 202 and moves `RUNNING → READY | FAILED`; the ADMIN page polls `GET /rag/claim-assessments/{claim_id}`. Rag looks the policy up itself (call J, `GET /internal/policies/{id}/coverage`) for the product, the start date and the amounts. `CLAIM_ASSESSED` (§7) is emitted when an assessment becomes `READY`. A CLIENT never receives a verdict: only the per-document `status` / `analysis.issues`.

Injection screening (`04` §6.10) adds no field and no error code here. An uploaded document whose text trips the screen is returned (200) as `NEEDS_ATTENTION` with the single issue `This file contains text that looks like instructions to an AI system. An officer will check it.`; a claim description that trips it makes the assessment `NEEDS_REVIEW` with warning `INJECTION_SUSPECTED` (the model is not called). In both cases an incident is reported (call L).

---
## 9. Client details — Profile (:8007)
PII is encrypted at rest, masked in every response and never logged (`04` §8). A user has at most one profile (keyed by `X-User-Id`).
```ts
type ProfileField = "full_name" | "date_of_birth" | "phone" | "email" | "pan" | "aadhaar_last4" | "address";
interface Address { line1: string /*3..120*/; city: string /*2..60*/; state: string /*2..60*/; pincode: string /*^[1-9][0-9]{5}$*/ }
interface ProfileInput {                       // PUT /profile body (full replace); unknown fields -> 422
  full_name: string /*2..100*/; date_of_birth: ISODate /*age 18..99 on today (UTC)*/;
  phone: string /*^[6-9][0-9]{9}$*/; email: string /*valid address, <= 120*/;
  pan: string | null /*^[A-Z]{5}[0-9]{4}[A-Z]$*/;
  aadhaar_last4: string | null /*^[0-9]{4}$ - the full Aadhaar number is never accepted*/;
  address: Address;
}
interface Profile {                            // EVERY value is masked (04 §8)
  user_id: UUID; full_name: string; date_of_birth: string; phone: string; email: string;
  pan: string | null; aadhaar_last4: string | null; address: Address; created_at: ISODateTime; updated_at: ISODateTime }
interface ProfileMatch { field: ProfileField; label: string; value: string /*masked*/ }
interface CustomerSummary { user_id: UUID; full_name: string; email: string; phone: string; updated_at: ISODateTime }  // masked
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` (`checks: {store}`) | 503 |
| `GET /profile` | CLIENT | – | 200 `Profile` (masked) | 404 (no profile yet) |
| `PUT /profile` | CLIENT | `ProfileInput` | 201 `Profile` when created, 200 when replaced | 422 |
| `POST /profile/reveal` | CLIENT | `{ fields: ProfileField[] /*1..7 unique*/ }` | 200 `{ values: Partial<ProfileInput> }` (plaintext of the requested fields only) | 404; 422 |
| `GET /profile/search` | CLIENT | query `q` (2..60 chars) | 200 `{ items: ProfileMatch[] }` (own fields whose value or label contains `q`, case-insensitive; values masked) | 404; 422 |
| `GET /profile/customers` | ADMIN | query: exactly ONE of `email`, `phone`, `pan` (exact match) | 200 `{ items: CustomerSummary[] }` (0 or 1 item, masked) | 422 (none or several given) |

Events (call I, best-effort, **never containing PII**; `04` §8): `PROFILE_CREATED`, `PROFILE_UPDATED`, `PROFILE_REVEALED` (`data.fields` = names only), `PROFILE_LOOKUP` (`data.by` = `email|phone|pan`, `data.found` = boolean).

---
## 10. Security — incidents and bans (:8008)
A register of CLIENTS whose input tripped the prompt-injection screen (`04` §6.10), and the ADMIN's ban list. It decides nothing by itself: an incident only appears in the list, and only an ADMIN bans or unbans (`04` §9). Store: `03` §9.
```ts
type IncidentSource = "ASSISTANT_QUESTION" | "CLAIM_DESCRIPTION" | "CLAIM_DOCUMENT" | "AGENT_MESSAGE";
type IncidentPattern = "IGNORE_INSTRUCTIONS" | "ROLE_OVERRIDE" | "PROMPT_PROBE" | "VERDICT_FORCING"
                     | "TAG_BREAKOUT" | "CHAT_MARKUP" | "JAILBREAK_PHRASE";          // the rule codes of 04 §6.10
interface IncidentIn {                                  // POST /internal/incidents body; unknown fields -> 422
  user_id: UUID; source: IncidentSource;
  patterns: IncidentPattern[];                          // 1..7, unique
  claim_id: UUID | null; submission_id: UUID | null; requirement_code: string | null;   // where it happened (null when not applicable)
  snippet: string;                                      // 0..200 chars: PII-redacted text around the first match
}
interface SecurityIncident {
  id: UUID; user_id: UUID; source: IncidentSource; patterns: IncidentPattern[];
  claim_id: UUID | null; submission_id: UUID | null; requirement_code: string | null;
  snippet: string;                                      // attacker-supplied text; shown to ADMIN only
  status: "OPEN" | "DISMISSED";                         // DISMISSED = the ADMIN judged it a false alarm
  request_id: string | null; created_at: ISODateTime;
  reviewed_by_user_id: UUID | null; reviewed_at: ISODateTime | null }   // set when dismissed
type StandingStatus = "ACTIVE" | "BANNED";
interface UserStanding {
  user_id: UUID; status: StandingStatus;
  incident_count: number; open_incident_count: number;  // all incidents / only OPEN ones
  last_incident_at: ISODateTime | null;
  banned_at: ISODateTime | null; banned_by_user_id: UUID | null; ban_reason: string | null;   // of the current ban; null unless BANNED
  updated_at: ISODateTime }
interface BanAction { id: UUID; user_id: UUID; action: "BAN" | "UNBAN"; reason: string | null;
                      actor_user_id: UUID; created_at: ISODateTime }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` (`checks: {store}`) | 503 |
| `POST /internal/incidents` | internal | `IncidentIn` | 201 `SecurityIncident` (new); 200 with the stored one when it is a repeat (below) | 422 `VALIDATION_ERROR` |
| `GET /internal/users/{user_id}/standing` | internal | – | 200 `{ user_id: UUID; status: StandingStatus }` (`ACTIVE` for a user with no record) | 422 (not a UUID) |
| `GET /security/incidents` | ADMIN | query `status` (`OPEN`\|`DISMISSED`), `user_id`, `source`, `page`, `page_size` | 200 `Page<SecurityIncident>` (newest first) | 422 |
| `POST /security/incidents/{id}/dismiss` | ADMIN | – | 200 `SecurityIncident` (`DISMISSED`; idempotent: a repeat changes nothing) | 404 |
| `GET /security/users` | ADMIN | query `status` (`ACTIVE`\|`BANNED`), `page`, `page_size` | 200 `Page<UserStanding>`: every user with at least one incident, most open incidents first, then latest incident first | 422 |
| `GET /security/users/{user_id}` | ADMIN | – | 200 `{ standing: UserStanding; actions: BanAction[] }` (actions newest first) | 404 (no incident was ever recorded for this user) |
| `POST /security/users/{user_id}/ban` | ADMIN | `{ reason: string /*10..300 chars*/ }` | 200 `UserStanding` (`BANNED`) | 404 (as above); 409 `INVALID_STATE_TRANSITION` (already banned); 422 |
| `POST /security/users/{user_id}/unban` | ADMIN | `{ reason: string \| null /*<=300 chars*/ }` | 200 `UserStanding` (`ACTIVE`) | 404; 409 `INVALID_STATE_TRANSITION` (not banned); 422 |

- **Repeats.** For `CLAIM_DESCRIPTION` and `CLAIM_DOCUMENT` an incident is unique per `(user_id, source, claim_id, submission_id, requirement_code)`: reporting it again (e.g. an assessment re-run, a re-upload) returns the stored incident with 200 and changes and emits nothing. `ASSISTANT_QUESTION` and `AGENT_MESSAGE` incidents are never merged.
- **Who can be banned.** Only a user with at least one incident; Rag reports incidents for CLIENTs only, so an ADMIN id never appears. Reasons are free text written by the ADMIN: they are stored and shown to ADMINs only and never copied into events or notifications.
- **Events** (call G, best-effort, `02` §7): `SECURITY_INCIDENT_RECORDED` on a new incident; `USER_BANNED` / `USER_UNBANNED` on an actual change only, each with a notification to the user: `Access suspended` / `Your access to the assistant and to filing claims has been suspended. Please contact support.` and `Access restored` / `Your access to the assistant and to filing claims has been restored.`
- The standing route is what the gateway calls (call M); it answers from the store with no caching. No route deletes an incident or a ban action.

---
## 11. Agents (:8009)
AI agents that work **for** a user over the other services' public APIs, always with that user's own rights (`01` §3 on-behalf-of calls). Rules: `04` §10; store: `03` §10. First agent: the client's **self-service assistant** and its **updates**.
```ts
type AgentName = "self_service";
type RefKind = "POLICY" | "CLAIM" | "INVOICE" | "PAYOUT";
interface AgentMessageIn { conversation_id?: UUID | null /*omit or null = start a new conversation*/; message: string /*1..1000*/ }
interface AgentReference { kind: RefKind; id: UUID; number: string /*POL-/CLM-/INV-/PAY- display number*/ }
interface AgentReply {
  conversation_id: UUID; message_id: UUID;
  status: "ANSWERED" | "CANNOT_HELP";             // CANNOT_HELP: outside what this agent can do or know (04 §10.2)
  reply: string;                                   // plain text, <= 2000 chars; never a UUID, never PII
  references: AgentReference[];                    // the records the reply is about (for links), from tool results only
  citations: Citation[];                           // from Rag (§8) when the ask_policy_documents tool was used, else []
  tools_used: string[];                            // tool names in call order (04 §10.3), may repeat
  planner: "foundry" | "rules";
  guard: "PASSED" | "REPLACED";                    // REPLACED: the model's text failed the fact guard and was replaced (04 §10.4)
  pii_removed: string[];                           // as RagAnswer.pii_removed
}
interface ConversationMessage { id: UUID; role: "user" | "agent"; text: string /*the user's text is stored redacted*/;
  references: AgentReference[]; citations: Citation[]; created_at: ISODateTime }
interface ConversationSummary { id: UUID; agent: AgentName; title: string /*first user message, redacted, <= 60 chars*/;
  message_count: number; created_at: ISODateTime; updated_at: ISODateTime }
interface Conversation extends ConversationSummary { messages: ConversationMessage[] /*oldest first*/ }
type UpdateKind = "POLICY_ACTIVATED" | "POLICY_CANCELLED" | "PAYMENT_FAILED"
                | "CLAIM_SUBMITTED" | "CLAIM_UNDER_REVIEW" | "CLAIM_APPROVED" | "CLAIM_REJECTED" | "CLAIM_PAID"
                | "INVOICE_DUE_SOON" | "POLICY_EXPIRING_30" | "POLICY_EXPIRING_7";
interface AgentUpdate {
  id: UUID; user_id: UUID; kind: UpdateKind;
  entity_type: "POLICY" | "CLAIM" | "INVOICE" | "PAYMENT"; entity_id: UUID | null;
  number: string | null;                           // display number of the entity, when it has one
  title: string /*<=100*/; message: string /*<=500*/; next_step: string | null /*<=200*/;   // fixed templates, 04 §10.5
  summary: string /*<=1200*/;                      // the email body text: written by the model from the record, or the fixed text (04 §10.5)
  summary_writer: "foundry" | "template";
  read: boolean; read_at: ISODateTime | null;
  email: "SIMULATED" | "OFF";                      // OFF: the user had email updates turned off at that time
  created_at: ISODateTime }
interface AgentPreferences { email_updates: boolean /*default true*/; updated_at: ISODateTime | null }
interface OutboxEmail { id: UUID; update_id: UUID; recipient_user_id: UUID; to: string /*user-<id>@example.invalid, 04 §10.6*/;
  subject: string; body: string; file: string /*name of the .eml file in AGENTS_MAIL_DIR*/; created_at: ISODateTime }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | public | – | 200 `Health` (`checks: {store}`) | 503 |
| `POST /agents/assistant/messages` | CLIENT | `AgentMessageIn` | 200 `AgentReply` (also `CANNOT_HELP`: a normal outcome) | 403 while banned (gateway, §1); 404 (`conversation_id` not found / not own); 422 `VALIDATION_ERROR` with `details: [{field: "message", issue: "looks like an instruction to the assistant; please ask a plain question"}]` when the message trips the injection screen (`04` §6.10; no model call, an incident is reported, call Q); 502/504 (the Foundry planner unreachable / timed out; a failing *tool* is not an error) |
| `GET /agents/assistant/conversations` | CLIENT (own) | query `page`, `page_size` | 200 `Page<ConversationSummary>` (newest `updated_at` first) | – |
| `GET /agents/assistant/conversations/{id}` | CLIENT (own) | – | 200 `Conversation` | 404 |
| `GET /agents/updates` | CLIENT (own) | query `unread` (bool), `page`, `page_size` | 200 `Page<AgentUpdate> & { unread_count: number }` | – |
| `POST /agents/updates/read-all` | CLIENT (own) | – | 200 `{ updated: number }` | – |
| `POST /agents/updates/{id}/read` | CLIENT (own) | – | 200 `AgentUpdate` (idempotent) | 404 |
| `GET /agents/preferences` | CLIENT (own) | – | 200 `AgentPreferences` (defaults when never set: `email_updates: true`, `updated_at: null`) | – |
| `PUT /agents/preferences` | CLIENT (own) | `{ email_updates: boolean }` | 200 `AgentPreferences` | – |
| `GET /agents/outbox` | ADMIN | query `recipient_user_id`, `page`, `page_size` | 200 `Page<OutboxEmail>` (newest first) | 422 |

Register `/agents/updates/read-all` before `/agents/updates/{id}/read`. Every `POST /agents/assistant/messages` that returns 200 emits one `AGENT_TURN_COMPLETED` (§7, call G, best-effort). A screened message (422) emits no such event; the incident is the record. The update loop has no public route: it runs inside the service (`04` §10.5).

### 11.1 Claim filing helper (agent B), plan advisor (agent A)
Both turn a CLIENT's own words into the fields of an existing form; neither stores the text nor changes anything. The client reviews the result and acts on the normal page (`POST /claims`, `POST /quotes`). Rules: `04` §10.8, §10.9.
```ts
interface ClaimDraftIn { message: string /*10..2000: what happened, in the client's words*/; policy_id?: UUID | null }
type DraftField = "policy" | "claim_type" | "incident_date" | "claimed_amount_inr";
interface ClaimDraft {
  policy_id: UUID | null; policy_number: string | null;      // one of the caller's ACTIVE policies, else null
  claim_type: ClaimType | null; incident_date: ISODate | null; claimed_amount_inr: Rupees | null;
  description: string;                                       // the redacted message, trimmed (the client's own words, never rewritten)
  missing: DraftField[];                                     // the fields left for the client to fill, in this order
  notes: string[];                                           // fixed sentences (04 §10.8), e.g. why a value was left out
  drafter: "foundry" | "rules"; pii_removed: string[] }
interface PlanAdviceIn { message: string /*3..1000*/; product_type?: ProductType | null }
type RequirementField = "product_type" | "desired_coverage_inr";
interface PlanAdvice {
  requirements: Requirements | null;                         // what was understood (§2.1); null while product or coverage is missing
  missing: RequirementField[];
  recommendation: RecommendationResult | null;               // Policy's own POST /plans/recommend for `requirements` (call O), else null
  explanation: string /*<=1200*/;                            // plain text; fact-guarded (04 §10.4) against the recommendation
  extractor: "foundry" | "rules"; explainer: "foundry" | "template"; guard: "PASSED" | "REPLACED"; pii_removed: string[] }
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `POST /agents/claim-helper/drafts` | CLIENT | `ClaimDraftIn` | 200 `ClaimDraft` (nothing is filed or stored) | 403 while banned; 404 (`policy_id` not found / not own); 422 `VALIDATION_ERROR` (as `POST /agents/assistant/messages` when the message trips the screen); 502/504 (Foundry) |
| `POST /agents/plan-advisor/advice` | CLIENT | `PlanAdviceIn` | 200 `PlanAdvice` (nothing stored) | 403 while banned; 422 `VALIDATION_ERROR` (screened message as above); 502/504 (Foundry; Policy's recommend route, call O) |

Each emits one event (call G, best-effort, no text): `AGENT_CLAIM_DRAFTED` / `AGENT_PLAN_ADVISED`.

### 11.2 Fraud watch (agent D), admin copilot (agent E), security analyst (agent F) — ADMIN only
Rules: `04` §10.10–§10.12; store: `03` §10.
```ts
type FraudSignalCode = "EARLY_CLAIM" | "NEAR_COVERAGE_LIMIT" | "FREQUENT_CLAIMS" | "DUPLICATE_INCIDENT" | "LATE_REPORT"
  | "ASSESSMENT_NOT_ELIGIBLE" | "ASSESSMENT_NEEDS_REVIEW" | "AMOUNT_NOT_SUPPORTED" | "DOCUMENT_PROBLEMS" | "INJECTION_SUSPECTED";
type RiskLevel = "LOW" | "MEDIUM" | "HIGH";
interface FraudSignal { code: FraudSignalCode; points: number; detail: string /*fixed template over numbers and dates*/ }
interface FraudReport {
  claim_id: UUID; claim_number: string; owner_user_id: UUID; policy_id: UUID; product_type: ProductType;
  claim_status: ClaimStatus; claimed_amount_inr: Rupees;
  score: number /*0..100*/; level: RiskLevel; signals: FraudSignal[];
  explanation: string /*<=600*/; explainer: "foundry" | "template";
  assessment_state: "NONE" | "RUNNING" | "READY" | "FAILED";   // the claim assessment (§8.1) the report was computed with
  created_at: ISODateTime; updated_at: ISODateTime }
type CopilotReason = "OVER_LIMIT" | "NOTHING_PAYABLE" | "NO_ASSESSMENT" | "ASSESSMENT_FAILED" | "NOT_ELIGIBLE"
  | "ASSESSMENT_WARNINGS" | "FRAUD_RISK" | "USER_BANNED" | "CLAIMS_REFUSED";
interface CopilotDecision {
  claim_id: UUID; claim_number: string; owner_user_id: UUID; product_type: ProductType;
  claimed_amount_inr: Rupees; limit_inr: Rupees; approved_amount_inr: Rupees | null;
  decision: "AUTO_APPROVED" | "LEFT_FOR_ADMIN"; reasons: CopilotReason[] /*[] when AUTO_APPROVED*/;
  fraud_score: number | null; created_at: ISODateTime }
interface CopilotStatus { enabled: boolean; limits_inr: Record<ProductType, Rupees> }
interface CopilotRun { enabled: boolean; scanned: number /*fraud reports written*/; evaluated: number;
  auto_approved: number; left_for_admin: number; waiting: number }
type AnalystSuggestion = "SUGGEST_BAN" | "WATCH" | "LIKELY_FALSE_ALARM";
interface BanSuggestion {
  user_id: UUID; suggestion: AnalystSuggestion; score: number /*0..100*/;
  open_incident_count: number; sources: IncidentSource[]; patterns: IncidentPattern[];
  first_incident_at: ISODateTime; last_incident_at: ISODateTime;
  reasons: string[];                                         // fixed sentences (04 §10.12)
  draft_ban_reason: string | null }                          // 10..300 chars for SUGGEST_BAN, else null; the ADMIN may use or edit it
```
| Method & path | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `GET /agents/fraud/reports` | ADMIN | query `level`, `page`, `page_size` | 200 `Page<FraudReport>` (score desc, then `updated_at` desc) | 422 |
| `GET /agents/fraud/reports/{claim_id}` | ADMIN | – | 200 `FraudReport` | 404 (no report yet) |
| `POST /agents/fraud/reports/{claim_id}/scan` | ADMIN | – | 200 `FraudReport` (computed now, replaces the stored one) | 404 (no such claim); 502/504 (Claims, Policy, Rag: calls O, T, W, V) |
| `GET /agents/copilot` | ADMIN | – | 200 `CopilotStatus` | – |
| `POST /agents/copilot/run` | ADMIN | – | 200 `CopilotRun` (one admin pass now: fraud scan, then the copilot; with the copilot disabled only the scan runs) | – (peer failures leave claims `waiting`) |
| `GET /agents/copilot/decisions` | ADMIN | query `decision`, `page`, `page_size` | 200 `Page<CopilotDecision>` (newest first) | 422 |
| `GET /agents/security-analyst/suggestions` | ADMIN | – | 200 `{ items: BanSuggestion[]; generated_at: ISODateTime }` (score desc; at most 50 people) | 502/504 (Security, call O) |

Register `/agents/copilot/run` and `/agents/copilot/decisions` before nothing else that could match them (no `{id}` route under `/agents/copilot`). Events (call G, best-effort, no text): `AGENT_COPILOT_DECIDED` per final decision. A copilot approval itself is recorded by Claims (`CLAIM_UNDER_REVIEW`, `CLAIM_APPROVED`, actor SYSTEM).
