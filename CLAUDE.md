# Insurance Microservices — Agent Operating Manual

Polyglot insurance platform: React frontend (roles `CLIENT`, `ADMIN`) + 10 backend services (the 7th, `rag`, is the assistant; the 8th, `profile`, holds client details; the 9th, `security`, keeps prompt-injection incidents and the admin's ban list; the 10th, `agents`, hosts the tool-using AI agents), built and run **natively on localhost first** (no Docker until every service passes its checks).

**`context/` is ground truth.** If code and context disagree, context wins. Never invent ports, routes, JSON fields, enums, or error codes. If something is missing or contradictory, stop and ask, or propose a context diff. Do not edit `context/` unless told to.

## Context map
| File | Authoritative for |
|---|---|
| `context/01-architecture.md` | service map, ports, call graph, consistency patterns, env vars, frontend surface |
| `context/02-api-contracts.md` | every route, JSON shape, status code, error code, event catalog |
| `context/03-data-models.md` | tables / collections / keys owned by each service |
| `context/04-domain-rules.md` | risk formula, state machines, ledger rules, RBAC matrix |

Harness (Phase 3): `harness/` (`features.json`, `progress.md`, `verify_local.py`, `quality_gate.sh`, `hooks/`), `.claude/settings.json`, `docker-compose.infra.yml`. Not written yet: `context/05-local-runbook.md`.

## Working protocol
1. Read `harness/features.json` and `harness/progress.md` before coding. If they don't exist yet (Phase 3), say so — don't invent them.
2. Build ONE service at a time, in this order: `notify` → `underwriting` → `policy` → `billing` → `claims` → `gateway` → `frontend` → `rag` (the RAG assistant was added after the first six: contract in `02` §8, rules in `04` §6) → `profile` (client details: `02` §9, `04` §8; plans + recommendations are in Policy: `02` §2, `04` §7) → `security` (incidents + bans: `02` §10, `03` §9, `04` §6.10 + §9; the screening itself lives in `rag`) → `agents` (self-service agent + client updates with simulated email, claim helper, plan advisor, and for ADMINs fraud watch, the copilot that auto-approves small claims (`04` §3.4) and the security analyst: `02` §11, `03` §10, `04` §10; it reads other services on behalf of the caller, except the update loop and the admin pass, `01` §3). For peers not built yet, use in-process fakes returning the exact shapes from `02`.
3. A feature is done only when: unit tests pass, contract tests match `02`, `GET /health` is `UP`, and the service runs natively on its port. Then update `harness/progress.md`.
4. Domain logic (scoring, state machines, payable amount, ledger posting) lives in **pure functions** with unit tests. HTTP handlers stay thin.
5. Never report work as complete on failing tests. Report failures with their output.

## Repo layout
```
CLAUDE.md
context/            ground truth
harness/            verification, memory, hooks (Phase 3)
services/{gateway,policy,claims,underwriting,billing,notify,rag,profile,security,agents}/
frontend/
```
Python service: `app/{main.py,api/,domain/,repo/,clients/}` + `tests/`. Node service: `src/{index.ts,routes/,domain/,repo/,clients/}` + `tests/`.

## Stack standards
- Node (gateway, claims): Node 20+, TypeScript `strict`, Express, `zod`, official `mongodb` driver (claims), vitest + supertest.
- Python (policy, underwriting, billing, notify, rag, profile, security, agents): Python 3.12, FastAPI + Pydantic v2, uvicorn, pytest + httpx; SQLAlchemy 2.0 + psycopg 3 (Postgres), redis-py (Redis), PyMongo async API (Mongo).
- Frontend: React 18 + Vite + TypeScript + Tailwind, React Router, TanStack Query. One typed API-client module; talks to the gateway only (`VITE_API_BASE_URL`). Token in `localStorage["access_token"]`; on 401 clear it and go to `/login`. Format rupees at the UI edge only (`Intl.NumberFormat("en-IN", {style:"currency", currency:"INR", maximumFractionDigits:0})` → `₹5,00,000`); show `*_number` fields, not UUIDs; show `error.message` and per-field `details`. Role route-guards are UX only.

## Cross-service standards (all languages)
- JSON keys `snake_case`. IDs are UUIDv4 lowercase strings (Mongo `_id` holds the UUID string; exposed as `id`).
- Timestamps: ISO-8601 UTC, milliseconds, `Z` → `2026-12-01T10:15:30.123Z`. Dates: `YYYY-MM-DD` (UTC). Store as `timestamptz` / BSON Date.
- Money: whole integer rupees (INR), fields end in `_inr`. No paise, no floats. Currency is always `INR` (constant, never stored).
- Errors (every non-2xx except `/health`): `{"error":{"code":"UPPER_SNAKE","message":"..."}}`; `details:[{field,issue}]` only on `VALIDATION_ERROR`. Override FastAPI/Express default error bodies so no other shape leaks.
- Every service exposes unauthenticated `GET /health` (shape in `02`).
- Lists: `?page=1&page_size=20` (max 100) → `{items,page,page_size,total}`.
- `X-Request-Id`: gateway generates one if absent; every service echoes it, forwards it on outbound calls, and logs it.
- Display numbers `POL-`/`CLM-`/`INV-`/`PAY-` + first 8 hex of id (uppercase) are computed at serialization, never stored.

## Security & RBAC
- Only the gateway verifies JWTs (HS256, `JWT_SECRET`, 60 min). It strips client-sent `X-User-Id` / `X-User-Role` / `X-Internal-Key`, then injects verified `X-User-Id`, `X-User-Role` (`CLIENT|ADMIN`) and `X-Internal-Key`.
- Every downstream route except `/health` requires `X-Internal-Key == INTERNAL_API_KEY`, else 401 `UNAUTHENTICATED`.
- `/internal/*` routes are service-to-service only: they require `X-Internal-Key`, ignore user headers, and are never proxied (gateway returns 404 for any path containing `/internal`).
- RBAC is enforced twice: gateway role guard (coarse) and the owning service (authoritative, plus ownership). Matrix in `04`.
- Wrong role → 403 `FORBIDDEN`. CLIENT touching another user's resource → 404 `NOT_FOUND` (never leak existence). Admin-only routes reject CLIENT tokens.
- Never log or store passwords, JWTs, or full payment tokens.
- PII (name, date of birth, phone, email, PAN, Aadhaar digits, address) is encrypted at rest in `profile`, masked in every API response, never logged and never placed in audit events, notifications or error messages (`04` §8). The assistant redacts PII from questions before they go anywhere (`04` §6.8).
- CLIENT-supplied text (assistant question, agent message, claim-helper and plan-advisor message, claim description, claim documents) is screened for prompt injection before a model sees it (`04` §6.10); hits are reported to `security`, which only an ADMIN turns into a ban (`04` §9, enforced at the gateway on seven AI routes, fail-open).

## Database-per-service (hard invariant)
- Each service owns its store exclusively (`03`). No service reads or writes another service's DB, imports its models, or holds its connection string.
- Other services' IDs are plain references: no foreign keys, no cross-store joins.
- Services talk only over HTTP, only along the call graph in `01`. A new call = a context change first.
- No distributed transactions; use the consistency patterns in `01`.
