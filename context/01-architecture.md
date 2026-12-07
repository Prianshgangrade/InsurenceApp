# 01 — Architecture

## 1. System diagram
```
              +--------------------------------------------------+
              |          React Frontend  (localhost:5173)        |
              |     [Client Portal]            [Admin Dashboard] |
              +-------------------------+------------------------+
                                        | REST/JSON, Bearer JWT
                                        v
              +--------------------------------------------------+
              | 1. API Gateway & Auth   :8000   Node.js + TS     |
              |    stateless: seeded users, JWT, role guard      |
              +---+---------+----------+---------+---------+-----+
        /quotes   |         |          |         |         | /notifications
        /policies |  /claims| /under-  | /billing|         | /audit
                  v         v  writing v         v         v
            +---------+ +---------+ +---------+ +---------+ +---------+
            |2.Policy | |3.Claims | |4.Under- | |5.Billing| |6.Notify |
            | :8001   | | :8002   | | writing | | :8004   | | & Audit |
            | FastAPI | | Express | | :8003   | | FastAPI | | :8005   |
            |         | |  (TS)   | | FastAPI | |         | | FastAPI |
            +----+----+ +----+----+ +----+----+ +----+----+ +----+----+
                 |           |           |           |           |
            PostgreSQL    MongoDB      Redis     PostgreSQL    MongoDB
            policy_db    claims_db    (db 0)     billing_db   notify_db
                                                 ACID ledger  audit/events
```

Service-to-service calls (direct HTTP on localhost, `/internal/*` only):
```
Policy  --(A) POST /internal/assessments ------------> Underwriting
Policy  --(B) POST /internal/invoices[/void] --------> Billing
Billing --(C) POST /internal/policies/{id}/activate -> Policy
Claims  --(D) GET  /internal/policies/{id}/coverage -> Policy
Claims  --(E) POST /internal/payouts ----------------> Billing
Billing --(F) POST /internal/claims/{id}/mark-paid --> Claims
Gateway, Policy, Claims, Billing, Security --(G) POST /internal/events --> Notify
Rag     --(H) POST /internal/events ----------------> Notify          (added with the RAG assistant)
Profile --(I) POST /internal/events ----------------> Notify          (added with client details)
Rag     --(J) GET  /internal/policies/{id}/coverage -> Policy         (added with claim documents: policy facts + start date)
Claims  --(K) POST /internal/claim-assessments -----> Rag             (added with claim documents: ask for a recommendation)
Rag     --(L) POST /internal/incidents ---------------> Security      (added with injection screening: report a suspicious input)
Gateway --(M) GET  /internal/users/{id}/standing ----> Security       (added with injection screening: is this client banned?)
Underwriting and Notify are leaf services: they make NO outbound calls.
```
The RAG assistant is a 7th backend service (`rag`, :8006, SQLite). The gateway proxies `/api/v1/rag/*` to it like any other service. Pipeline detail: `04` section 6. External cloud dependencies of `rag` (outside the service call graph, both optional with local fallbacks): Azure Blob Storage (document sources) and Microsoft Foundry (chat + embedding deployments).
The client-details service is an 8th backend service (`profile`, :8007, SQLite, PII encrypted at rest, `04` §8); the gateway proxies `/api/v1/profile/*` to it. The plan catalog and plan recommendations live in the Policy service (`02` §2, `04` §7).
The security service is a 9th backend service (`security`, :8008, SQLite; `02` §10, `03` §9, `04` §9). `rag` screens CLIENT-supplied text for prompt-injection attempts (`04` §6.10) and reports each hit to it (call L); an ADMIN reviews the incidents and may **ban** or **unban** a client; the gateway asks it before proxying the four AI routes of a CLIENT (call M, fail-open). The gateway proxies `/api/v1/security/*` to it. It never bans anyone on its own.

## 2. Services and ports
| # | Service | Dir | Port | Stack | Store (exclusive owner) | DB / namespace | Why this language |
|---|---|---|---|---|---|---|---|
| 1 | API Gateway & Auth | `services/gateway` | 8000 | Node.js + TS, Express | none (in-memory seeded users) | – | I/O-bound proxy, JWT, shares TS types with frontend |
| 2 | Policy | `services/policy` | 8001 | Python, FastAPI | PostgreSQL | `policy_db` | relational integrity, constraint-heavy lifecycle |
| 3 | Claims | `services/claims` | 8002 | Node.js + TS, Express | MongoDB | `claims_db` | document-shaped claim with embedded status history |
| 4 | Underwriting | `services/underwriting` | 8003 | Python, FastAPI | Redis | key prefix `uw:` | pure scoring logic; ephemeral cached assessments |
| 5 | Billing & Payouts | `services/billing` | 8004 | Python, FastAPI | PostgreSQL | `billing_db` | ACID double-entry ledger, big-int arithmetic |
| 6 | Notify & Audit | `services/notify` | 8005 | Python, FastAPI | MongoDB | `notify_db` | schemaless, append-only event documents |
| 7 | RAG Assistant | `services/rag` | 8006 | Python, FastAPI | SQLite file | `RAG_DATABASE_PATH` | hybrid retrieval + grounded answers over policy/claims documents; sources in Azure Blob Storage, chat + embedding models from Microsoft Foundry (local stand-ins when not configured) |
| 8 | Client details (Profile) | `services/profile` | 8007 | Python, FastAPI | SQLite file | `PROFILE_DATABASE_PATH` | client PII with field-level encryption, masked views, audited reveal |
| 9 | Security (incidents + bans) | `services/security` | 8008 | Python, FastAPI | SQLite file | `SECURITY_DATABASE_PATH` | register of prompt-injection incidents per user and the admin's ban list |
| – | Frontend | `frontend` | 5173 | React + Vite + TS + Tailwind | – | – | dual-role SPA |

Local infra: one PostgreSQL (two databases, one DB user each), one MongoDB (two databases), one Redis. Startup order is in the future `05-local-runbook.md`.

## 3. Communication rules
- Frontend → Gateway only. Gateway → services only via the public routes in `02` (path prefix `/api/v1` stripped, no other rewriting).
- Service → service: direct HTTP/JSON, never through the gateway, never via a broker. Only the calls in §4 exist; any other call is forbidden.
- Headers: public routes carry `X-Internal-Key`, `X-User-Id`, `X-User-Role`, `X-Request-Id`. Internal calls carry `X-Internal-Key` and `X-Request-Id` only.
- Timeouts: gateway→service 10 s; service→service 5 s; calls to Notify and to Security 2 s. No automatic retries; callers surface failures as 502 `UPSTREAM_UNAVAILABLE` / 504 `UPSTREAM_TIMEOUT`.
- Mapping of a downstream failure: unreachable / connection error / 5xx → 502; timeout → 504. A peer 4xx is passed through **only** where `02` says so (Policy relays Underwriting 422 and Billing 409 `INVOICE_ALREADY_PAID`; Claims maps Policy 404 → 404); any other peer 4xx on an `/internal` call is a contract bug → 502.
- No request chain may revisit a service already in the chain (no sync cycles / deadlocks). Call K returns `202` at once and Rag's assessment runs in the background without calling Claims, so Claims → Rag → Policy has no cycle.
- Claim-document upload (`PUT /rag/claim-submissions/{id}/documents/{code}`) is synchronous and makes one model call with an 8 s timeout, so it fits the gateway's 10 s budget. The claim assessment is the only long model call (25 s) and always runs in the background.
- CORS: gateway allows origin `http://localhost:5173` only.

## 4. Call graph (exhaustive)
| ID | Caller → Callee | Endpoint | Triggered by | Failure policy |
|---|---|---|---|---|
| – | Gateway → Policy / Claims / Underwriting / Billing / Notify / Rag / Profile / Security | public routes (proxy) | any `/api/v1/*` request | relay status + body; down→502, timeout→504 |
| – | Gateway → the six original services | `GET /health` | `GET /api/v1/system/health` | per-service 2 s; down = `DOWN`. `rag` is not in `SystemHealth` (its enum is fixed in `02` §1); it serves its own `/health` |
| A | Policy → Underwriting | `POST /internal/assessments` | `POST /quotes` | FAIL: no quote persisted |
| B | Policy → Billing | `POST /internal/invoices` | `POST /policies` | FAIL: nothing persisted |
| B | Policy → Billing | `POST /internal/invoices/void` | cancel of `PENDING_PAYMENT` policy | FAIL: policy not cancelled |
| C | Billing → Policy | `POST /internal/policies/{id}/activate` | successful invoice payment | COMMIT-THEN-SYNC |
| D | Claims → Policy | `GET /internal/policies/{id}/coverage` | `POST /claims` | FAIL: no claim persisted |
| E | Claims → Billing | `POST /internal/payouts` | `POST /claims/{id}/approve` | FAIL: claim stays `UNDER_REVIEW` |
| F | Billing → Claims | `POST /internal/claims/{id}/mark-paid` | `POST /billing/payouts/{id}/disburse` | COMMIT-THEN-SYNC |
| G | Gateway / Policy / Claims / Billing / Security → Notify | `POST /internal/events` | events in the catalog (`02` §7) | BEST-EFFORT |
| H | Rag → Notify | `POST /internal/events` | every `POST /rag/query` (`RAG_QUERY_ANSWERED` / `RAG_QUERY_ESCALATED`) | BEST-EFFORT |
| I | Profile → Notify | `POST /internal/events` | profile create / update / reveal / admin lookup (`PROFILE_*`, `02` §7) | BEST-EFFORT |
| J | Rag → Policy | `GET /internal/policies/{id}/coverage?incident_date=` | `POST /rag/claim-submissions`; the background claim assessment | FAIL: no submission created (assessment: `FAILED`, re-runnable) |
| K | Claims → Rag | `POST /internal/claim-assessments` | `POST /claims` (BEST-EFFORT: logged, claim still `201`); `POST /claims/{id}/assessment` (failure surfaced 502/504) | see left |
| L | Rag → Security | `POST /internal/incidents` | the injection screen (`04` §6.10) fires on a CLIENT's assistant question, claim description or claim document | BEST-EFFORT (2 s; logged; the request is handled as if Security were up) |
| M | Gateway → Security | `GET /internal/users/{id}/standing` | a CLIENT request to `POST /rag/query`, `POST /rag/claim-submissions`, `PUT /rag/claim-submissions/{id}/documents/{code}` or `POST /claims` | FAIL-OPEN (2 s; unreachable / timeout / 5xx: logged, the request goes on); `BANNED` → 403 `FORBIDDEN` |

## 5. Consistency patterns (no distributed transactions)
- **FAIL-FAST**: call peers *before* persisting. If a peer fails, persist nothing and return 502/504. Peer endpoints used this way are idempotent (Billing: key `policy_id` / `claim_id`).
- **COMMIT-THEN-SYNC**: owner commits its own state, including a `*_synced=false` flag, then calls the peer's idempotent internal endpoint, then sets the flag `true`. If the peer call fails: respond 502/504, keep the local commit; re-calling the same public endpoint resumes only the sync step.
- **BEST-EFFORT** (Notify): fire after the primary operation is committed; swallow and log errors; never change the primary response.
- Emit events only on an actual state change, never on idempotent replays.
- Concurrency: Postgres services use `SELECT ... FOR UPDATE` on the row being transitioned; Claims uses compare-and-set (`findOneAndUpdate` with `{_id, status: <expected>}`).

## 6. Key flows
**Quote → buy → pay → active**
1. CLIENT `POST /quotes` → Policy validates → (A) Underwriting scores → Policy stores quote → (G) `QUOTE_CREATED`.
2. CLIENT `POST /policies {quote_id}` → Policy locks quote, generates policy id → (B) Billing creates invoice (OPEN) → Policy inserts policy `PENDING_PAYMENT`, quote → `CONVERTED` → (G) `POLICY_CREATED`.
3. CLIENT `POST /billing/invoices/{id}/pay` → Billing records payment + ledger, invoice `PAID` → (C) Policy `ACTIVE` (start/end dates set) → (G) `PAYMENT_SUCCEEDED`, `POLICY_ACTIVATED`.

**Claim → review → approve → payout → paid**
1. CLIENT `POST /claims` → (D) Policy coverage check → Claims stores `SUBMITTED` → (G) `CLAIM_SUBMITTED`.
2. ADMIN `POST /claims/{id}/review` → `UNDER_REVIEW` → (G) `CLAIM_UNDER_REVIEW`.
3. ADMIN `POST /claims/{id}/approve` → (E) Billing creates payout `PENDING` → Claims `APPROVED` → (G) `CLAIM_APPROVED`. (or `/reject` → `REJECTED`, terminal.)
4. ADMIN `POST /billing/payouts/{id}/disburse` → Billing records ledger, payout `PAID` → (F) Claims `PAID` → (G) `PAYOUT_DISBURSED`, `CLAIM_PAID`.

**Claim documents → recommendation → human decision** (`04` §6.9)
1. CLIENT `POST /rag/claim-submissions {policy_id, claim_type, incident_date}` → (J) Policy coverage → Rag picks the wording in force on the policy's start date and derives the required-document checklist.
2. CLIENT `PUT /rag/claim-submissions/{id}/documents/{code}` per requirement → Rag stores the file in Blob Storage (`claim-documents/…`), analyses it, returns its status and issues. The client can replace a file before filing.
3. CLIENT `POST /claims {…, submission_id}` → as above → (K) Rag `POST /internal/claim-assessments` → `202`; in the background Rag reads the wording, the documents and the claim and stores a `ClaimAssessment` → (H) `CLAIM_ASSESSED`.
4. ADMIN opens the claim, sees the recommendation (verdict, cited clauses, document findings, warnings, `max_payable_inr`) and the files, then decides with `/review`, `/approve` or `/reject` as in the flow above. The model never changes a claim.

**Suspicious input → incident → admin decision** (`04` §6.10, §9)
1. A CLIENT sends a question, a claim description or a claim document. `rag` screens it with a rule-based tripwire; on a hit the input is not given to the model (question: 422; document: `NEEDS_ATTENTION`; description: the assessment is held for review) and `rag` reports an incident (L).
2. `security` stores the incident (PII-redacted snippet, never the whole text) → (G) `SECURITY_INCIDENT_RECORDED`. Nobody is banned automatically.
3. ADMIN opens `/admin/security`, reads the incidents and either **dismisses** one (false alarm) or **bans** the person (reason required) → (G) `USER_BANNED` + a notification to the client. An ADMIN can **unban** at any time → (G) `USER_UNBANNED`.
4. While banned, a CLIENT's four AI routes answer 403 `FORBIDDEN` (M); everything else (policies, billing, notifications, reading their own claims) keeps working.

## 7. Environment variables
A service gets variables only for stores it owns and peers it calls (anything else is a violation).

| Service | Variables |
|---|---|
| all backend | `PORT`, `INTERNAL_API_KEY`, `LOG_LEVEL` |
| gateway | `JWT_SECRET`, `JWT_EXPIRES_IN_SECONDS=3600`, `CORS_ORIGIN=http://localhost:5173`, `SEED_USERS_FILE`, `POLICY_SERVICE_URL`, `CLAIMS_SERVICE_URL`, `UNDERWRITING_SERVICE_URL`, `BILLING_SERVICE_URL`, `NOTIFY_SERVICE_URL`, `RAG_SERVICE_URL` (default `http://localhost:8006`; rag down -> `/rag/*` answers 502), `PROFILE_SERVICE_URL` (default `http://localhost:8007`; profile down -> `/profile/*` answers 502), `SECURITY_SERVICE_URL` (default `http://localhost:8008`; security down -> `/security/*` answers 502, and the ban check on the four AI routes fails open) |
| policy | `POLICY_DATABASE_URL`, `UNDERWRITING_SERVICE_URL`, `BILLING_SERVICE_URL`, `NOTIFY_SERVICE_URL` |
| claims | `CLAIMS_MONGO_URL`, `POLICY_SERVICE_URL`, `BILLING_SERVICE_URL`, `NOTIFY_SERVICE_URL`, `RAG_SERVICE_URL` (default `http://localhost:8006`; rag down -> the claim is still filed, the assessment is simply missing) |
| underwriting | `UNDERWRITING_REDIS_URL` |
| billing | `BILLING_DATABASE_URL`, `POLICY_SERVICE_URL`, `CLAIMS_SERVICE_URL`, `NOTIFY_SERVICE_URL` |
| notify | `NOTIFY_MONGO_URL` |
| rag | `RAG_DATABASE_PATH` (default `./rag.sqlite3`), `NOTIFY_SERVICE_URL`, `POLICY_SERVICE_URL` (claim documents, call J), `SECURITY_SERVICE_URL` (default `http://localhost:8008`; incident reports, call L; security down -> the report is skipped), `RAG_CONFIDENCE_THRESHOLD` (default `0.35`). **Azure Blob Storage** (document sources): `AZURE_STORAGE_CONNECTION_STRING`, or `AZURE_STORAGE_ACCOUNT_URL` (Entra ID / managed identity via `DefaultAzureCredential`); `AZURE_STORAGE_CONTAINER` (default `rag-documents`); when neither is set a local folder `RAG_LOCAL_BLOB_DIR` (default `./blobs`) is used instead. **Microsoft Foundry** (models): `FOUNDRY_ENDPOINT` (OpenAI-compatible base URL, e.g. `https://<resource>.openai.azure.com/openai/v1`), `FOUNDRY_API_KEY`, `FOUNDRY_CHAT_DEPLOYMENT` (chat model deployment name: all three set -> generator `foundry`, else the local extractive generator), `FOUNDRY_EMBEDDING_DEPLOYMENT` (optional: with endpoint + key set, embeddings come from Foundry, else the local hashing stand-in) |
| profile | `PROFILE_DATABASE_PATH` (default `./profile.sqlite3`), `NOTIFY_SERVICE_URL`, `PII_ENCRYPTION_KEY` (**required**, a Fernet key: 32 url-safe base64 bytes; the service refuses to start without a valid one; losing it makes stored profiles unreadable) |
| security | `SECURITY_DATABASE_PATH` (default `./security.sqlite3`), `NOTIFY_SERVICE_URL` |
| frontend | `VITE_API_BASE_URL=http://localhost:8000/api/v1` |

Service URLs default to `http://localhost:<port>` from §2.

## 8. Frontend surface (calls the gateway only)
| Role | Routes |
|---|---|
| public | `/login` |
| CLIENT | `/client` (dashboard), `/client/quotes/new`, `/client/quotes/:id`, `/client/policies`, `/client/policies/:id`, `/client/claims`, `/client/claims/new` (three steps: claim details → the documents the policy's wording requires, one upload slot each with the per-document result and a replace option → review and submit; no verdict is shown), `/client/claims/:id` (also lists the submitted documents and their statuses), `/client/billing` (invoices + payouts, pay action), `/client/notifications`, `/client/assistant` (the full conversation view; shares the session's question history; `?q=<question>` asks on load), `/client/plans` (browse, compare up to 3, find the best plan; `?product=` preselects a product), `/client/profile` (my details). A search bar in the client header (every page) and one on the dashboard **answer in place** (a panel under the header bar, a card under the dashboard bar) and never navigate away; the PII-redaction of `04` §6.8 is also applied in the browser before a question is sent |
| ADMIN | `/admin` (stats + system health), `/admin/policies`, `/admin/claims` (queue by status; each row shows the policy's underwriting risk **at purchase** and the model's recommendation, advice only), `/admin/claims/:id` (review / approve / reject, plus the **assessment card**: recommended verdict, cited clauses, document findings with each file viewable, warnings, `max_payable_inr`, "run assessment again"; the decision stays with the admin), `/admin/billing` (invoices, payouts + disburse, ledger, summary), `/admin/underwriting`, `/admin/audit`, `/admin/assistant` (ask), `/admin/knowledge` (documents: list + add), `/admin/plans` (plan catalog: create / edit / archive), `/admin/customers` (masked customer lookup), `/admin/security` (prompt-injection incidents and the people behind them: filter, dismiss, open a person), `/admin/security/users/:userId` (one person: standing, incidents, ban / unban history, **Ban** with a required reason and **Unban**) |

After login redirect by role; a wrong-role route redirects to the user's own home.
