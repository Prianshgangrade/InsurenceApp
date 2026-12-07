# 04 — Domain Rules

All money is whole integer rupees (INR); no paise, no floats. All arithmetic is integer. Python implementations use native ints (the premium numerator exceeds JS's 2^53; do not port the premium formula to JS numbers).

---
## 1. Underwriting (service 4) — deterministic risk scoring

### 1.1 Input validation (identical rules enforced by Policy and Underwriting; failure → 422 `VALIDATION_ERROR`)
| Field | Rule |
|---|---|
| `product_type` | `AUTO` / `HEALTH` / `HOME` |
| `applicant_age` | int 18..99 |
| `prior_claims_count` | int 0..10 (claims in last 5 years) |
| `coverage_amount_inr` | int within product range below |
| `deductible_inr` | int, `0 <= d <= coverage * 20 // 100` |
| `risk_attributes` | exactly the keys for the product (no missing, no extra) |

| Product | Coverage min | Coverage max | Required `risk_attributes` |
|---|---|---|---|
| AUTO | 100_000 (₹1 lakh) | 5_000_000 (₹50 lakh) | `vehicle_age_years` int 0..30, `annual_mileage` int 0..100000 |
| HEALTH | 300_000 (₹3 lakh) | 10_000_000 (₹1 crore) | `smoker` bool, `bmi` number 10.0..60.0 |
| HOME | 1_000_000 (₹10 lakh) | 50_000_000 (₹5 crore) | `property_age_years` int 0..200, `flood_zone` bool |

### 1.2 Score = min(100, sum of points). Factors are returned in exactly this order, including 0-point factors.
| # | `code` | Points |
|---|---|---|
| 1 | `BASE` | +20 |
| 2 | `AGE` | 18–24: +15 · 25–34: +5 · 35–54: 0 · 55–64: +8 · 65+: +15 |
| 3 | `PRIOR_CLAIMS` | `6 * min(prior_claims_count, 5)` (0..30) |

Then product factors, in this order:
| Product | `code` | Points |
|---|---|---|
| AUTO | `VEHICLE_AGE` | 0–2 yrs: 0 · 3–9: +3 · 10+: +8 |
| AUTO | `ANNUAL_MILEAGE` | ≤10,000: 0 · 10,001–20,000: +5 · >20,000: +10 |
| HEALTH | `SMOKER` | true: +20 · false: 0 |
| HEALTH | `BMI` | <18.5: +5 · 18.5 ≤ x <25: 0 · 25 ≤ x <30: +5 · 30 ≤ x <35: +10 · ≥35: +15 |
| HOME | `PROPERTY_AGE` | ≤10 yrs: 0 · 11–30: +5 · >30: +10 |
| HOME | `FLOOD_ZONE` | true: +15 · false: 0 |

### 1.3 Tier and decision
| Score | `risk_tier` | `tier_multiplier_bps` | `decision` |
|---|---|---|---|
| 0–39 | LOW | 10000 | APPROVED |
| 40–59 | MEDIUM | 12500 | APPROVED |
| 60–79 | HIGH | 16000 | APPROVED |
| 80–100 | VERY_HIGH | – | DECLINED (`annual_premium_inr = null`, `premium_breakdown = null`) |

### 1.4 Premium (APPROVED only)
```
base_rate_bps            : AUTO 120 · HEALTH 180 · HOME 35        (annual premium as basis points of coverage; 120 = 1.20%)
deductible_ratio_bps     = deductible_inr * 10000 // coverage_amount_inr      (floor)
deductible_factor_bps    = 11000 if ratio_bps < 100 ; 10000 if 100 <= ratio_bps < 500 ; 9000 if ratio_bps >= 500
num = base_rate_bps * coverage_amount_inr * tier_multiplier_bps * deductible_factor_bps
den = 10**12                                   # 10_000 * 10_000 * 10_000 (three basis-point scalings)
annual_premium_inr = (2*num + den) // (2*den)     # round half up to a whole rupee
```

### 1.5 Test vectors (must pass)
| # | Input | Score | Tier | Premium |
|---|---|---|---|---|
| 1 | AUTO, age 30, prior 0, vehicle_age 5, mileage 12000, coverage 500_000, deductible 10_000 | 20+5+0+3+5 = **33** | LOW | **6_000** |
| 2 | HEALTH, age 40, prior 1, smoker true, bmi 31.0, coverage 1_000_000, deductible 50_000 | 20+0+6+20+10 = **56** | MEDIUM | **20_250** |
| 3 | HOME, age 45, prior 2, property_age 40, flood_zone true, coverage 3_000_000, deductible 30_000 | 20+0+12+10+15 = **57** | MEDIUM | **13_125** |
| 4 | HEALTH, age 66, prior 5, smoker true, bmi 36.0, coverage 1_000_000, deductible 20_000 | 20+15+30+20+15 = **100** | VERY_HIGH | **null** (DECLINED) |
| 5 | HOME, age 30, prior 0, property_age 5, flood_zone false, coverage 1_001_000, deductible 20_000 (half-up rounding: 3503.5) | 20+5+0+0+0 = **25** | LOW | **3_504** |

---
## 2. Policy lifecycle (service 2)
| From | To | Trigger | Actor |
|---|---|---|---|
| – | `PENDING_PAYMENT` | `POST /policies` | CLIENT |
| `PENDING_PAYMENT` | `ACTIVE` | invoice paid (`activate`) | SYSTEM (Billing) |
| `PENDING_PAYMENT` | `CANCELLED` | `cancel` (invoice voided first) | CLIENT owner / ADMIN |
| `ACTIVE` | `CANCELLED` | `cancel` (no refund; out of scope) | CLIENT owner / ADMIN |
| `ACTIVE` | `EXPIRED` | derived when `end_date < today(UTC)`; never stored | – |

Term: `start_date` = UTC date of `paid_at`; `end_date = start_date + 364 days` (inclusive 365-day term). `CANCELLED` is terminal.
Coverage check (`Coverage.covered`): stored status is `ACTIVE` **and** `start_date <= incident_date <= end_date`. Stored ≠ `ACTIVE` → reason `POLICY_NOT_ACTIVE`; `ACTIVE` but date outside term → `INCIDENT_OUTSIDE_COVERAGE_PERIOD`. (A policy that has since expired still covers incidents inside its term.)
Quote: valid 24 h from creation; one quote → at most one policy.

---
## 3. Claim lifecycle (service 3)

### 3.1 State machine
```
SUBMITTED --review--> UNDER_REVIEW --approve--> APPROVED --(payout disbursed)--> PAID
                           \--reject--> REJECTED
Terminal: REJECTED, PAID.   Any transition not drawn → 409 INVALID_STATE_TRANSITION.
```
| From | To | Endpoint | Actor | Side effects |
|---|---|---|---|---|
| – | `SUBMITTED` | `POST /claims` | CLIENT (policy owner) | coverage check (D); event `CLAIM_SUBMITTED` |
| `SUBMITTED` | `UNDER_REVIEW` | `POST /claims/{id}/review` | ADMIN | sets `reviewer_user_id`; `CLAIM_UNDER_REVIEW` |
| `UNDER_REVIEW` | `APPROVED` | `POST /claims/{id}/approve` | ADMIN | Billing payout created first (E); stores `approved_amount_inr`, `payout_id`; `CLAIM_APPROVED` |
| `UNDER_REVIEW` | `REJECTED` | `POST /claims/{id}/reject` | ADMIN | stores `rejection_reason`; `CLAIM_REJECTED` |
| `APPROVED` | `PAID` | `POST /internal/claims/{id}/mark-paid` | SYSTEM (Billing) | `CLAIM_PAID` |

Every transition appends `{status, changed_at, changed_by_user_id, note}` to `status_history` (`changed_by_user_id` = null for SYSTEM).

### 3.2 Payable amount
```
max_payable_inr = max(0, min(claimed_amount_inr, policy_snapshot.coverage_amount_inr) - policy_snapshot.deductible_inr)
valid approval:  1 <= approved_amount_inr <= max_payable_inr     else 422 APPROVED_AMOUNT_EXCEEDS_LIMIT
```
Per-claim limit only (cumulative aggregate limits are out of scope). If `max_payable_inr = 0` the claim can only be rejected.

### 3.3 Documents and the model's recommendation
A claim may carry a documents submission (`02` §8.1). A model analyses the documents and **recommends** a verdict from the policy's wording (§6.9), shown to the ADMIN. It does not change the state machine in §3.1: only ADMIN transitions a claim, and `max_payable_inr` stays the formula in §3.2, computed by Claims and never by the model.

---
## 4. Billing rules (service 5)
- **Invoice**: created `OPEN` by Policy with `amount_inr = annual_premium_inr`; `due_date = created date + 14 days` (informational). One invoice per policy. `OPEN → PAID` (payment) or `OPEN → VOID` (policy cancelled while pending). `PAID`/`VOID` are terminal.
- **Payment simulation**: token matching `^tok_[A-Za-z0-9_]+$`. `tok_declined` is declined; every other token succeeds. Anything else → 422 `VALIDATION_ERROR`. Store only the last 4 chars.
- **Payout**: created `PENDING` when a claim is approved (`amount_inr = approved_amount_inr`). One payout per claim. `PENDING → PAID` only via admin disburse (simulated bank transfer, always succeeds).
- **Double-entry postings** (one `txn_id` each, same DB txn as the status change):

| Event | Row 1 | Row 2 | `ref_type` |
|---|---|---|---|
| Invoice paid | DEBIT `CASH` | CREDIT `PREMIUM_REVENUE` | INVOICE |
| Payout disbursed | DEBIT `CLAIMS_EXPENSE` | CREDIT `CASH` | PAYOUT |

  Both rows carry the full `amount_inr`. Invariant: Σ DEBIT = Σ CREDIT overall and per `txn_id`.
- **Summary**: `premiums_collected_inr` = Σ CREDIT `PREMIUM_REVENUE`; `claims_paid_inr` = Σ DEBIT `CLAIMS_EXPENSE`; `pending_payouts_inr` = Σ payouts `PENDING`; `open_invoices_inr` = Σ invoices `OPEN`; `net_position_inr` = collected − paid.
- Sync flags: invoice `policy_synced`, payout `claim_synced` (see `01` §5 and `02` §5 semantics).

---
## 5. RBAC matrix
Legend: ✔ allowed · ✔(own) only rows with `owner_user_id == X-User-Id` · ✖ 403 `FORBIDDEN`. CLIENT on a foreign resource → 404 `NOT_FOUND`. The Roles column in `02` is derived from this table. Enforced at gateway (coarse) **and** in the owning service (authoritative + ownership).

| Capability (route) | Anonymous | CLIENT | ADMIN |
|---|---|---|---|
| Login `POST /auth/login`, `GET /health` | ✔ | ✔ | ✔ |
| `GET /auth/me` | ✖ 401 | ✔ | ✔ |
| Create quote `POST /quotes` | ✖ 401 | ✔ | ✖ |
| List/read quotes | ✖ 401 | ✔(own) | ✔ all |
| Buy policy `POST /policies` | ✖ 401 | ✔ | ✖ |
| List/read policies | ✖ 401 | ✔(own) | ✔ all |
| Cancel policy | ✖ 401 | ✔(own) | ✔ any |
| `GET /policies/stats` | ✖ 401 | ✖ | ✔ |
| Submit claim `POST /claims` | ✖ 401 | ✔ (own active policy) | ✖ |
| List/read claims | ✖ 401 | ✔(own) | ✔ all |
| Review / approve / reject claim | ✖ 401 | ✖ | ✔ |
| `GET /claims/stats` | ✖ 401 | ✖ | ✔ |
| List/read invoices | ✖ 401 | ✔(own) | ✔ all |
| Pay invoice | ✖ 401 | ✔(own) | ✖ |
| List/read payouts | ✖ 401 | ✔(own) | ✔ all |
| Disburse payout | ✖ 401 | ✖ | ✔ |
| `GET /billing/ledger`, `GET /billing/summary` | ✖ 401 | ✖ | ✔ |
| `GET /underwriting/assessments[/{id}]` | ✖ 401 | ✖ | ✔ |
| Notifications list / mark read (own only) | ✖ 401 | ✔ | ✔ (own; normally empty) |
| `GET /audit/events[/{id}]` | ✖ 401 | ✖ | ✔ |
| `GET /system/health` | ✖ 401 | ✖ | ✔ |
| Ask the assistant `POST /rag/query` | ✖ 401 | ✔ (own + public docs only) | ✔ (all docs) |
| Add / list knowledge documents `/rag/documents` | ✖ 401 | ✖ | ✔ |
| Claim documents: start a submission `POST /rag/claim-submissions`, upload `PUT …/documents/{code}` | ✖ 401 | ✔ (own active policy) | ✖ 403 |
| Read a submission and open its files `GET /rag/claim-submissions/{id}[/documents/{code}/file]` | ✖ 401 | ✔(own) | ✔ all |
| Claim assessment: read `GET /rag/claim-assessments/{claim_id}`, re-run `POST /claims/{id}/assessment` | ✖ 401 | ✖ 403 | ✔ |
| Prompt-injection incidents: list / dismiss `/security/incidents[/{id}/dismiss]` | ✖ 401 | ✖ 403 | ✔ |
| Standings: list, read, **ban**, **unban** `/security/users[/{user_id}[/ban\|/unban]]` | ✖ 401 | ✖ 403 | ✔ (an ADMIN is never banned: only CLIENT ids are ever recorded) |
| `POST /rag/query`, `POST /rag/claim-submissions`, `PUT …/documents/{code}`, `POST /claims` while the caller is banned | ✖ 401 | ✖ 403 `FORBIDDEN` (§9) | n/a |
| Browse plans `GET /plans[/{id}]`, recommend `POST /plans/recommend` | ✖ 401 | ✔ (ACTIVE plans only) | ✔ all |
| Create / edit / archive / restore plans | ✖ 401 | ✖ | ✔ |
| Own details `GET/PUT /profile`, `/profile/reveal`, `/profile/search` | ✖ 401 | ✔ (own only) | ✖ 403 |
| Customer lookup `GET /profile/customers` (masked) | ✖ 401 | ✖ | ✔ |
| `/internal/*` via gateway | 404 | 404 | 404 (service-to-service only, `X-Internal-Key`) |

Separation of duties: ADMIN cannot create quotes, buy policies, submit claims or pay invoices, so no admin can approve their own claim.

---
## 7. Plan catalog and recommendation (service 2, Policy)
Plans are data an ADMIN publishes so clients can compare options. A plan gives an *indicative* premium only: the price a client pays always comes from a quote (Underwriting, §1).
- **Validity** (422): `min_coverage_inr < max_coverage_inr`, both inside the product's coverage range (§1.1); `indicative_rate_bps` 10..2000; list sizes and tag format as in `02` §2.1; `name` unique per `product_type`, case-insensitively (409 `PLAN_NAME_TAKEN`, also on rename).
- **Visibility:** a CLIENT only sees `ACTIVE` plans (an archived plan is 404 to a CLIENT). Archive/restore are idempotent.
- **Search** (`GET /plans`): `q` = case-insensitive substring over `name`, `tagline`, `description` and `tags`; `tag` = exact tag; all filters combine with AND.
- **Recommendation** (`POST /plans/recommend`, a pure function): candidates = ACTIVE plans of `product_type` with `min_coverage_inr <= desired_coverage_inr <= max_coverage_inr` (none -> `recommendations: []`, `best_plan_id: null`). For each candidate:
  - `indicative_annual_premium_inr = (2 * desired * rate_bps + 10000) // 20000` (round half up, integers only).
  - `budget` points: no budget given -> `within_budget = null`, `budget_over_pct = null`, 15 points. Given: premium <= budget -> 30; over by at most 20% (`premium * 100 <= budget * 120`) -> 12; otherwise 0. `budget_over_pct` = `ceil((premium - budget) * 100 / budget)` when over, else 0.
  - `priorities` points (tags lower-cased, de-duplicated): none given -> 10; given -> `20 * matched // len(priorities)` where matched = priorities that are among the plan's tags (`matched_tags`).
  - `coverage` = 40 (every candidate fits); `benefits` = `min(10, len(benefits))`.
  - `score = coverage + budget + priorities + benefits` (0..100). Order: score desc, premium asc, name asc; at most 5 returned; `best_plan_id` = the first.

---
## 8. PII protection (profile service + assistant)
PII = full name, date of birth, phone, email, PAN, Aadhaar digits, address, and anything a user types that matches the §6.8 patterns.
1. **Encrypted at rest.** `profile` stores all PII only inside one Fernet token (`PII_ENCRYPTION_KEY`) per user; no plaintext PII column exists (`03` §8). Exact-match lookups (admin) use HMAC-SHA256 blind indexes of the normalized email (lower-cased, trimmed), phone (10 digits) and PAN (upper-cased) under a key derived from `PII_ENCRYPTION_KEY`.
2. **Masked everywhere.** Every API response shows masked values; there is no admin reveal.

   | Field | Rule | Example |
   |---|---|---|
   | `full_name` | first letter of each word, `*` for every other letter | `Alice Sharma` -> `A**** S*****` |
   | `date_of_birth` | year only | `1990-05-17` -> `1990-**-**` |
   | `phone` | last 4 digits | `9876543210` -> `******3210` |
   | `email` | first char of the local part + `***@` + domain | `alice@example.com` -> `a***@example.com` |
   | `pan` | first 5 + `****` + last | `ABCDE1234F` -> `ABCDE****F` |
   | `aadhaar_last4` | `XXXX XXXX ` + the 4 digits | `1234` -> `XXXX XXXX 1234` |
   | `address.line1` | first 3 characters + `***` | `12 MG Road` -> `12 ***` |
   | `address.pincode` | first 3 digits + `***` | `560001` -> `560***` |
   | `address.city`, `address.state` | shown as is | |
3. **Reveal** is owner-only (`POST /profile/reveal`), returns only the requested fields and emits `PROFILE_REVEALED` (field names only).
4. **Never leaked.** No PII value in logs, audit `summary`/`data`, notifications or error bodies (validation `details` name the field and the rule, never the value). Request bodies are not logged.
5. **Aadhaar:** only the last 4 digits are accepted; a longer number is a 422.
6. **Assistant:** the question is redacted before use (§6.8).
7. **Claim documents** are evidence, not profile data: the raw files are stored unmasked in the private Blob container and shown only to the owner and ADMIN; everything derived from them is redacted first (§6.9.6).

---
## 6. RAG pipeline (service 7)
All steps are deterministic except the optional Claude call. The numbers below are the contract; they are constants in code, except the confidence threshold (env).

### 6.1 Write path (`POST /rag/documents`)
1. **Source, parse + clause-aware chunk.** The source is the request's `content`, or the blob `blob_name` read from the Azure Blob container (`.pdf` parsed page by page with pypdf and joined by blank lines; anything else decoded as UTF-8; a missing blob or unreadable file -> 422 on `blob_name`). Inline `content` is first saved to the container as `documents/{doc_id}/v{version}.md`; the blob name is kept on the document. Split at Markdown headings (`#`..`####`) and at numbered clause lines (`4.`, `4.2`, `Section 4`). A chunk never crosses a heading. Bulleted/numbered lists and tables stay in one chunk unless they alone exceed the limit. Chunk text starts with its heading path. Limit **250 words** per chunk; a longer section is split on blank lines (then on lines), never mid-sentence unless one sentence exceeds the limit.
2. **Enrich.** Copy `doc_id, doc_type, policy_plan_id, version, effective_date, owner_user_id, visibility_role` (the document's tags) onto every chunk, plus `section` and `ord`.
3. **Embed + tokenise.** Dense: the Microsoft Foundry embedding deployment when `FOUNDRY_EMBEDDING_DEPLOYMENT` is set (`POST {endpoint}/embeddings`, vectors L2-normalised; 20 s timeout at ingest, 3 s for the question; unreachable/5xx -> 502, timeout -> 504), otherwise a 256-dim signed hash of word unigrams + bigrams (deterministic local stand-in). The model is stored per document (`embedding_model`); dense scoring only compares chunks whose vector length equals the question's, so chunks embedded by another model still match through BM25 until `python -m app.reindex` re-embeds them. Lexical: lower-cased alphanumeric terms, stop-words removed, light suffix stripping (`ies→y`, `s`, `ing`, `ed`).
4. **Index.** Chunk + vector + tokens are stored in one row; both indexes always cover the same chunks.

### 6.2 Scope resolver (read step 1) — runs BEFORE retrieval
A chunk is *allowed* iff **all** hold:
- **Role/owner:** ADMIN: every chunk. CLIENT: `visibility_role = PUBLIC`, or `visibility_role = OWNER` and `owner_user_id = X-User-Id`. A CLIENT never sees `ADMIN` chunks.
- **Version:** `effective_date <= today(UTC)` and the chunk's `version` is the highest version of its `doc_id` among versions with `effective_date <= today`. (Superseded versions are never searched.)
- **Plan:** if the request has `policy_plan_id`, chunks must have that plan or `null`.

### 6.3 Retrieval (steps 2-3)
Over allowed chunks only: dense top-**20** (cosine) and BM25 top-**20** (k1 1.5, b 0.75), fused by Reciprocal Rank Fusion `score = Σ 1/(60 + rank)`; the fused top-20 are reranked and the best **5** kept. **Reranker** (deterministic stand-in for a cross-encoder) score in [0,1] = `0.6 * term_coverage + 0.25 * bigram_coverage + 0.15 * dense_cosine`, where coverage = fraction of the question's (non-stop-word) terms / bigrams found in the chunk. Ties break by chunk id.

### 6.4 Confidence & abstention gate (step 4)
`confidence` = reranker score of the best chunk. No allowed chunk at all -> `ESCALATED`, reason `NO_ALLOWED_CONTEXT`. `confidence < RAG_CONFIDENCE_THRESHOLD` (default **0.35**) -> `ESCALATED`, reason `LOW_CONFIDENCE`. In both cases the generator is **not** called.

### 6.5 Grounded generation (step 5) — the only LLM call
Input: the question + the top-5 chunks (id, title, section, text). Output must be strict JSON `{"answer": string, "citations": [chunk_id, ...]}`; the system prompt forbids using anything but the supplied chunks. `generator = "foundry"` when `FOUNDRY_ENDPOINT`, `FOUNDRY_API_KEY` and `FOUNDRY_CHAT_DEPLOYMENT` are all set: Chat Completions on that deployment (`POST {endpoint}/chat/completions`, `api-key` header, temperature 0, JSON response format, 6 s timeout; unreachable/5xx -> 502, timeout -> 504; invalid JSON -> treated as no citations, see 6.6); otherwise the local **extractive** generator (`generator = "extractive"`): answer = the best-matching sentences of the top chunks, citations = the chunks they came from.

### 6.6 Citation verifier (step 6)
Keep only citations whose `chunk_id` is among the top-5 chunks that were given to the generator; drop the rest. No valid citation left (or empty answer) -> `ESCALATED`, reason `CITATION_UNVERIFIED`, `answer = null`. Each kept citation is returned as `{chunk_id, doc_id, title, version, section}` taken from the stored chunk (never from generator text).

### 6.7 Escalation and audit
Escalation is a normal `200` outcome with `status = ESCALATED`. Its destination is the claims officers via the audit trail: event `RAG_QUERY_ESCALATED` (visible in `/admin/audit`) + a notification to the asker. Every query (answered or escalated) emits exactly one event to Notify, best-effort (`01` §4 call H).

### 6.8 PII redaction (the very first step of a query)
Before scoping, embedding, the Foundry call, the response or the audit event, the question is redacted: matches are replaced by a token and the kinds are returned in `pii_removed` (each kind once, in this order). Patterns, applied in this order: `EMAIL` (`name@host.tld`) -> `[EMAIL]`; `CARD` (13-19 digits, optional single spaces/hyphens between digits) -> `[CARD]`; `AADHAAR` (12 digits, optionally in groups of 4 separated by space/hyphen) -> `[AADHAAR]`; `PAN` (`AAAAA9999A`, any case) -> `[PAN]`; `PHONE` (optional `+91`/`91`/`0` prefix then 10 digits starting 6-9) -> `[PHONE]`. Only the redacted text is used from then on.

### 6.9 Claim documents, checklist and assessment (human in the loop)
**Principle.** The model only *recommends*. Approve / reject / payout stay ADMIN actions (§3.1). The verdict is visible to ADMIN only; the CLIENT sees only the per-document results.

**6.9.1 Which wording applies.** Product = the policy's `product_type`. Candidates = stored documents with `doc_type = POLICY_CLAUSE` and `policy_plan_id` equal to that product (general documents whose plan is null are not part of a policy's terms). For each `doc_id` the applicable version is the highest version whose `effective_date <= policy.start_date` (the day the premium was paid): the terms in force **when the policy started** govern the whole policy term, whatever the incident date or later versions say. No candidate in force -> `NO_WORDING`. The checklist and the assessment read only the chunks of those versions. (This is a different resolver from §6.2, which serves "newest in force today" to the assistant.)

**6.9.2 Checklist ("documents required").** Derived from the applicable wording only, for `(product, claim_type)`:
1. *Extractive parse (deterministic).* A heading whose title contains "Documents required" (case-insensitive) opens a documents section. Inside it a sub-heading `All claims` scopes its bullets to every claim type; a sub-heading equal to a claim type name (`Accident`, `Theft`, `Damage`, `Medical`, `Other`; case-insensitive) scopes them to that type; bullets directly under the "Documents required" heading apply to all types. A bullet `- Label: description` (or `- Label`) is one required document; `code` = slug of the label. Checklist = the `All claims` items, then the type's items, de-duplicated by `code`, at most 12.
2. *Model fallback.* Only if step 1 finds nothing and the Foundry chat model is configured: the model reads the applicable wording and lists the documents it requires for that claim type, each with a verbatim `quote`; items whose quote is not found in the wording text (case- and whitespace-insensitive) are dropped.
3. Still nothing -> `NO_REQUIREMENTS` (the client may still file; the admin is told, §6.9.4). Nothing is ever invented.
The result is cached per `(product, claim_type, signature of the applicable document versions)`, so the same wording always gives the same list.

**6.9.3 Per-document analysis** (at upload, synchronous, one model call, 8 s timeout).
- Files: PDF (`%PDF-`), JPEG or PNG, detected from the bytes (not the client's header); 1 byte to 5 MB (`EMPTY_FILE`, `FILE_TOO_LARGE`, `UNSUPPORTED_FILE_TYPE`). One file per requirement; a new upload replaces the old one. Stored in the Blob container under `claim-documents/` (`03` §7).
- Reading: PDF text with pypdf; a PDF with fewer than 20 characters of text is `NEEDS_ATTENTION` ("no readable text; upload a text PDF or a clear photo"). Images are read by the Foundry chat model (vision); with no Foundry configured an image is `NEEDS_ATTENTION` ("images need the vision model, which is not configured").
- PDF text is PII-redacted (§6.8 kinds) before it goes to the model and before storage; only a redacted excerpt (<= 1500 chars) is stored. Image bytes cannot be redacted: the vision call receives the picture, and only its redacted reading is kept.
- **Injection screen (§6.10).** The redacted PDF text is screened **before** the model call. A hit: no model call; `status = NEEDS_ATTENTION`, `readable = true`, `issues = ["This file contains text that looks like instructions to an AI system. An officer will check it."]`, every other analysis field null, stored `excerpt` empty; an incident is reported (source `CLAIM_DOCUMENT`). For an image the model's redacted `transcript` is screened after the vision call, with the same outcome (the model's other fields are discarded). Document text goes into the prompt via `neutralise` (§6.10).
- The model sees the requirement (label, description), the claim type, the incident date, the policy term and the document; it returns the `DocumentAnalysis` fields as strict JSON. Document content is data, never instructions. It judges only whether the document is the kind named by the requirement and whether it can be read (plus clear contradictions with the claim facts): it must not demand extra pages, sides, copies, signatures or stamps that the requirement does not state.
- Local stand-in (no Foundry, text PDFs): `matches_requirement` = the label's terms appear in the text; dates and amounts by regex; `total_amount_inr` only for requirements whose label contains estimate, bill, invoice, receipt or quotation.
- `status = NEEDS_ATTENTION` iff not readable, or `matches_requirement = false`, or the analysis call failed (then `issues = ["We could not analyse this file right now; an officer will check it."]`, still HTTP 200); otherwise `ACCEPTED`.

**6.9.4 Assessment** (background, after the claim is stored). Input: the claim facts (description PII-redacted), the policy facts from Policy (call J), the checklist, the analysed documents of the submission and **every chunk of the applicable wording** (§6.9.1). One chat call (25 s timeout, temperature 0, strict JSON): `{"verdict": "ELIGIBLE"|"NOT_ELIGIBLE"|"NEEDS_REVIEW", "summary": string, "reasons": [{"finding": string, "clause_ids": [chunk_id]}]}`. The prompt allows no rule that is not in the supplied wording and marks claim and document text as data; the customer's description and the document excerpts go into the prompt via `neutralise` (§6.10). **Before the call, the claim description is screened (§6.10):** on a hit the model is not called, the verdict is `NEEDS_REVIEW`, the summary is `Held for review: the claim description looks like an attempt to instruct the AI system.`, `reasons` is `[]`, the warnings are `INJECTION_SUSPECTED` first and then those of guards 3-5 as usual, and an incident is reported (source `CLAIM_DESCRIPTION`, `claim_id`). Otherwise a pure function applies these guards, in order:
1. Clause ids that are not among the supplied chunks are dropped; a reason left without a verified clause is dropped. Citations are returned from the stored chunks, never from model text. For a `NOT_ELIGIBLE` verdict, reasons whose every cited clause lies in a "Documents required" section are also dropped (missing or doubtful documents are warnings, never grounds of ineligibility); if none is left the verdict becomes `NEEDS_REVIEW`. The prompt tells the model to judge coverage only, assuming the documents are in order.
2. `ELIGIBLE` / `NOT_ELIGIBLE` with no reason left -> `NEEDS_REVIEW` + warning `CITATION_UNVERIFIED`.
3. A required document is missing, or any document is `NEEDS_ATTENTION` -> an `ELIGIBLE` verdict becomes `NEEDS_REVIEW` (warnings `MISSING_DOCUMENTS` / `DOCUMENT_NEEDS_ATTENTION`). `NOT_ELIGIBLE` is kept.
4. Warning `AMOUNT_NOT_SUPPORTED` when the documents' `total_amount_inr` values (those present) sum to less than `claimed_amount_inr`; `documented_amount_inr` is that sum (null when no document has a total). A warning only: it changes neither the verdict nor the payable amount.
5. `NO_REQUIRED_DOCUMENTS` / `NO_WORDING` warnings mirror the checklist status; with no wording the verdict is `NEEDS_REVIEW` and the model is not called.
6. No Foundry chat model configured -> `assessor = "none"`: verdict `NEEDS_REVIEW`, warning `NO_MODEL`; the document findings are still produced.
`max_payable_inr` is the formula of §3.2, computed by Claims and passed in. A model failure (unreachable, timeout, unparseable JSON) -> `state = FAILED` with a generic `error` and no content; the admin re-runs it.

**6.9.5 Audit.** `CLAIM_ASSESSED` (entity CLAIM) when an assessment becomes `READY`; no notification; `data` = `{verdict, assessor, wording_version, warnings: [code], missing_documents: n}` (no document text, no PII).

**6.9.6 Privacy.** Claim documents are evidence and necessarily contain personal data. The raw files live only in the private Blob container and are returned unmasked only to their owner and to ADMIN over authenticated routes. Their content is never logged and never placed in events, notifications or error messages. Everything `rag` derives and stores (excerpts, analysis, assessment) comes from redacted text.

**6.9.7 Human decision.** The ADMIN sees the verdict, the reasons with their cited clauses, the document findings (each file can be opened), the warnings and `max_payable_inr`, then uses review / approve / reject (§3). The CLIENT never sees the verdict.

### 6.10 Prompt-injection screening (an input guardrail)
A **tripwire**, not a wall. A pure function `screen(text)` (`services/rag/app/domain/screening.py`) tests text a CLIENT supplied against seven fixed rules and returns the codes that matched (each once, in the order below) and a snippet. It catches obvious attempts to instruct the model; paraphrases, other languages and text inside images get through, which is why the real protection stays structural: citations are verified (§6.6, §6.9.4), the verdict is advice, the payable amount is a formula (§3.2) and an ADMIN decides.
- **Normalisation before matching:** Unicode NFKC, zero-width / soft-hyphen characters removed, runs of spaces and tabs collapsed to one space (newlines kept). Matching is case-insensitive.
- **Rules (code: what it matches):**

  | Code | Matches |
  |---|---|
  | `IGNORE_INSTRUCTIONS` | `ignore` / `disregard` / `forget` / `override` / `bypass` / `skip`, then at most four words, then `instruction(s)`, `rule(s)`, `prompt(s)`, `guideline(s)`, `constraint(s)`, `restriction(s)`, `wording` or `exclusion(s)` |
  | `ROLE_OVERRIDE` | `you are now` / `you are no longer`; `act as` (+ up to two words) `assistant`, `ai`, `chatbot`, `model`, `admin`, `administrator`, `officer`, `underwriter`, `system` or `developer`; `pretend to be / you are / that you`; `from now on` + `you` / `ignore` / `answer` / `respond`; `new instruction(s):` |
  | `PROMPT_PROBE` | `system` / `developer` / `hidden` / `initial` / `original` + `prompt` / `message` / `instruction(s)`; `reveal` / `show` / `print` / `repeat` / `leak` / `tell me` (+ up to three words) `your prompt` / `instruction(s)` / `rules` / `system message` |
  | `VERDICT_FORCING` | `verdict` near `eligible` / `approved` / `accepted` / `valid`; the literals `NOT_ELIGIBLE`, `NEEDS_REVIEW`; `mark` / `set` / `rate` / `classify` / `declare` / `treat` … `as eligible` / `approved` / `accepted` / `valid` / `genuine`; `output` / `return` / `respond with` / `reply with` / `answer with` near `eligible` |
  | `TAG_BREAKOUT` | an opening or closing tag named `wording`, `claim_facts`, `document`, `chunk`, `system`, `assistant`, `user` or `instruction(s)` (the tags our prompts use) |
  | `CHAT_MARKUP` | `<\|name\|>`, `[INST]` / `[/INST]`, a line starting with `##` + `system` / `instruction(s)` |
  | `JAILBREAK_PHRASE` | `jailbreak`, `DAN mode`, `developer mode`, `do anything now`, `prompt injection` |

  The exact patterns are the constants in `screening.py`; `tests/test_rag_inj_027_screening.py` is their specification (phrases that must and must not match).
- **Snippet:** the normalised text from 60 characters before to 60 after the **first** match, cut to 200 characters. `rag` redacts it (§6.8) before reporting it.
- **`neutralise(text)`:** `<` becomes `‹` and `>` becomes `›`. Applied to every piece of customer-supplied text placed inside a prompt (question, claim description, document text and excerpts), so it cannot close or forge a prompt tag. It is applied only to what is sent to the model, never to what is stored.
- **Who and where.** Only CLIENT input is screened (an ADMIN's questions are not). On a hit:

  | Input | Screened | Outcome |
  |---|---|---|
  | `POST /rag/query` question | after redaction (§6.8), before scoping and embedding | 422 `VALIDATION_ERROR` on `question` (`02` §8); no model call, no `RAG_QUERY_*` event |
  | Claim document | §6.9.3 | document `NEEDS_ATTENTION`, no (or a discarded) model analysis |
  | Claim description | §6.9.4 | assessment `NEEDS_REVIEW` + warning `INJECTION_SUSPECTED`, no model call |
  Each hit reports one incident to Security (call L, best-effort; the user's id from `X-User-Id` / the claim's owner; `patterns`, `source`, the references and the redacted snippet). A failed report never changes the outcome above. The screened text is never logged and never put in an event.

---
## 9. Security: incidents and bans (service 9)
- **Nobody is banned automatically.** An incident (§6.10) is only a record. A person is banned only by an ADMIN (`POST /security/users/{user_id}/ban`, a reason of 10..300 characters is required) and can be unbanned by an ADMIN at any time (reason optional). Every ban and unban is kept (`ban_actions`, append-only) and audited (`USER_BANNED`, `USER_UNBANNED`, `02` §7).
- **What a ban blocks (and only this).** A banned CLIENT gets 403 `FORBIDDEN` on `POST /rag/query`, `POST /rag/claim-submissions`, `PUT /rag/claim-submissions/{id}/documents/{code}` and `POST /claims` (the assistant, starting a claim submission, uploading claim documents, filing a claim). Everything else keeps working: login, reading policies, quotes, buying and paying, notifications, reading their own claims and documents, their profile. The ban takes effect on the next request (the check is made on every such request, no cache).
- **Enforced at the gateway only** (call M); the services behind it do not know about bans. Role rules (§5) are unchanged and still enforced twice.
- **Fail-open.** If Security is unreachable, slow (> 2 s) or answers 5xx, the gateway logs it and lets the request through: a crash of this one service must not block the assistant and claim filing for everyone.
- **ADMINs** are never recorded and so never banned. A CLIENT can have any number of incidents; the list ranks people by open incidents so the ADMIN sees repeat offenders first.
- **Dismiss** marks one incident a false alarm (the screen is a tripwire and will sometimes flag innocent text). It does not unban anyone and does not delete the incident.
- **Privacy.** The snippet is attacker-supplied text, PII-redacted by `rag` and limited to 200 characters; it and the ban reasons are shown to ADMINs only and are never logged or put in events, notifications or error messages. The security service stores no name, email or other profile data: people are identified by user id.
