# Insurance Microservices

A polyglot insurance platform: a React frontend (roles `CLIENT` and `ADMIN`) in front of an API gateway and eight backend services. It runs **natively on localhost** (no Docker needed).

| Component | Port | Stack | Store |
|---|---|---|---|
| frontend | 5173 | React 18, Vite, TypeScript, Tailwind | none |
| gateway | 8000 | Node 20, Express, TypeScript | none (seeded users, JWT) |
| policy | 8001 | Python 3.12, FastAPI | PostgreSQL `policy_db` |
| claims | 8002 | Node 20, Express, TypeScript | MongoDB `claims_db` |
| underwriting | 8003 | Python, FastAPI | Redis |
| billing | 8004 | Python, FastAPI | PostgreSQL `billing_db` |
| notify | 8005 | Python, FastAPI | MongoDB `notify_db` |
| rag (assistant) | 8006 | Python, FastAPI | SQLite `rag.sqlite3` |
| profile (client details) | 8007 | Python, FastAPI | SQLite `profile.sqlite3` (PII encrypted) |
| security (injection incidents + bans) | 8008 | Python, FastAPI | SQLite `security.sqlite3` |

The frontend talks to the gateway only. The `context/` folder is the source of truth for ports, routes, data models and rules.

## Quick start (everything already installed)

Run these in **Git Bash**, from the repo root (`C:\Training\Day19`).

```bash
# 1. Databases: PostgreSQL (:5433), MongoDB (:27017), Redis (:6379)
bash harness/infra/native/infra.sh start

# 2. All nine backend services (gateway :8000 ... security :8008)
bash harness/infra/native/services.sh start

# 3. Frontend
cd frontend
npm run dev
```

Open <http://localhost:5173> and sign in.

| Role | Email | Password |
|---|---|---|
| Client | `alice@example.com` | `Client@123` |
| Admin | `admin@insure.local` | `Admin@123` |

> Use **Git Bash**, not PowerShell. In PowerShell, `bash` is the WSL launcher and does nothing.

Check, stop and logs:

```bash
bash harness/infra/native/infra.sh status        # databases
bash harness/infra/native/services.sh status     # every service with its /health reply

bash harness/infra/native/services.sh stop       # stop the services
bash harness/infra/native/infra.sh stop          # stop the databases
bash harness/infra/native/infra.sh wipe          # stop and DELETE the Postgres and Mongo data

# Logs: C:\tools\logs\<service>.log  (for example C:\tools\logs\gateway.log)
```

`services.sh start` also loads the sample data before starting: 15 dummy insurance plans into `policy` and the sample knowledge base into `rag`. Both steps are safe to repeat.

## First-time setup

Skip this if the project already runs on your machine.

**Prerequisites**

- Windows with Git Bash, Python 3.12 and Node 20.12 or newer.
- PostgreSQL 16 installed at `C:\Program Files\PostgreSQL\16\bin`. Only its binaries are used. The project runs its own instance on port **5433** with data in `C:\tools\pgdata`, so a PostgreSQL already on 5432 is left alone.
- MongoDB 7 unzipped to `C:\tools\mongodb` and Redis for Windows in `C:\tools\redis`.

`infra.sh start` creates the Postgres cluster, roles and databases, and the Mongo users, on its first run.

**Python services** (`notify`, `underwriting`, `billing`, `policy`, `rag`, `profile`, `security`): one virtual environment per service, from Git Bash:

```bash
for s in notify underwriting billing policy rag profile security; do
  ( cd services/$s \
    && python -m venv .venv \
    && .venv/Scripts/python -m pip install -e ".[dev]" )
done
```

**Node services and the frontend:**

```bash
( cd services/gateway && npm install )
( cd services/claims  && npm install )
( cd frontend         && npm install )
```

**Profile service key (required).** `profile` encrypts all personal details and refuses to start without a key. Create `services/profile/.env` from `services/profile/.env.example` and paste a generated key into it:

```bash
cd services/profile
.venv/Scripts/python -m app.keygen
```

Back this key up. If it is lost, every stored profile becomes unreadable.

**Assistant models (optional).** Without `services/rag/.env`, the assistant still works. It keeps documents in a local `./blobs` folder and answers by extracting text from the retrieved passages. To use Azure Blob Storage and Microsoft Foundry models, copy `services/rag/.env.example` to `services/rag/.env` and fill in the storage connection string, the Foundry endpoint and key, and the chat and embedding deployment names. Never commit `.env` files. After switching the embedding model, re-embed the documents:

```bash
cd services/rag
.venv/Scripts/python -m app.reindex
```

## Claim documents and the model's recommendation

Filing a claim is a three-step flow: details, then the documents the policy's own terms and conditions require, then review and submit.

- The required documents come from the "Documents required" section of the policy wording that was in force **when the policy started**. If that wording lists none, the client can still file and an officer reviews it.
- Each upload (PDF, JPG or PNG, up to 5 MB) is stored in the `claim-documents/` folder of the Blob container and checked. The client sees a per-document result and can replace a file before submitting.
- After filing, the model reads the wording, the documents and the claim, and gives the **admin** a recommendation: verdict, the clauses it relied on, document findings, warnings and the maximum payable amount (cover cap, then deductible, never below 0). It never changes a claim. The admin approves or rejects as before, and the client never sees the verdict.
- The recommendation needs the Foundry chat model. Without it the admin still sees the document findings and "No model configured". Image documents need the vision-capable chat model (`gpt-4o` works).
- After pulling this feature, restart the services and refresh the sample wordings once so they carry the document lists:

```bash
bash harness/infra/native/services.sh stop && bash harness/infra/native/services.sh start
cd services/rag && .venv/Scripts/python -m app.seed --refresh
```

## Running one service by hand

`services.sh` sets each service's environment for you. To run one yourself, start it from its folder with the variables from its `.env.example`:

```bash
# Python service (example: notify)
cd services/notify
.venv/Scripts/python -m app

# Node service (gateway or claims)
cd services/gateway
npm start
```

Start order matters when a service calls another: `notify`, `underwriting`, `billing`, `policy`, `claims`, `rag`, `profile`, `security`, then `gateway`.

## Prompt-injection screening and bans

The assistant question, the claim description and the uploaded claim documents of a **client** are screened for obvious prompt-injection attempts (for example "ignore all previous instructions") before a model sees them. A hit is reported to the `security` service; nobody is banned automatically.

- **What the client sees:** a flagged assistant question is refused with a message, a flagged document is marked "needs attention", and a flagged claim description holds the model's recommendation for the officer.
- **What the admin does:** open **Security** in the admin menu (`/admin/security`), read the incidents, **Dismiss** a false alarm, or open a person and **Ban** them (a reason is required). **Unban** works at any time.
- **What a ban blocks:** the assistant, starting a claim submission, uploading claim documents and filing a claim. Everything else keeps working. The ban applies on the next request.
- If the `security` service is down, nothing is blocked (the check fails open) and incidents are simply not recorded.

## Tests and checks

```bash
# Lint, typecheck and unit tests for everything, or for one target
bash harness/quality_gate.sh
bash harness/quality_gate.sh policy          # notify | underwriting | policy | billing | claims | gateway | frontend | rag | profile | security
bash harness/quality_gate.sh --quick         # skips the slow frontend production build

# Frontend on its own
cd frontend
npm test                # unit and UI tests
npm run typecheck
npm run lint
npm run build           # type check plus production build into frontend/dist

# Live checks against the running stack (health, contracts, client and admin journeys)
pip install httpx
python harness/verify_local.py
python harness/verify_local.py --suite health
```

A built frontend can be served locally with `npm run preview` in `frontend` (also on port 5173).

## Troubleshooting

- **"Cannot reach the server. Check that the API gateway is running"**: the stack is not running. Processes stop when the terminal or session that started them closes. Run `infra.sh start`, then `services.sh start`, then check `curl http://localhost:8000/health`.
- **`npm run dev` says port 5173 is already in use**: a dev server is already running. Open <http://localhost:5173>. Vite binds IPv6 (`[::1]`), so a check against `127.0.0.1` can wrongly report it down.
- **A service shows `DOWN` or "did NOT open"**: read its log in `C:\tools\logs\<service>.log`.
- **`profile` does not start**: `services/profile/.env` is missing or has no `PII_ENCRYPTION_KEY`.
- **Assistant answers look wrong or empty after changing models or documents**: restart `rag` (`services.sh stop`, then `start`) and run `python -m app.reindex` if you changed the embedding model.
- **Docker**: `docker-compose.infra.yml` describes the same databases for machines that have Docker, with PostgreSQL on 5432. `services.sh` assumes the native setup above (PostgreSQL on 5433), so adjust the database URLs if you use Docker.

## Repo layout

```
CLAUDE.md           working rules for the agent
context/            ground truth: architecture, API contracts, data models, domain rules
harness/            features.json, progress.md, verify_local.py, quality_gate.sh, native infra scripts
services/{gateway,policy,claims,underwriting,billing,notify,rag,profile,security}/
frontend/
```
