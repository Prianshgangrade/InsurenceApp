# Docker & VM Deployment Guide

This guide covers containerizing the full Insurance Microservices stack (3 backing stores, 9 backend services, and the React SPA behind Nginx), pushing it to GitHub, and running it on a Linux VM with Docker.

## Architecture in Docker

- **Single public entry point**: `frontend` (Nginx on `APP_PORT`, default `80`) serves the built React app and reverse-proxies `/api/v1/*` to `http://gateway:8000`. Because the browser talks same-origin `/api/v1`, it works on `localhost`, any VM IP, or any domain without rebuilding the frontend.
- **Internal network (`insurance-net`)**: `postgres`, `mongo`, `redis`, and all 9 backend services communicate over Docker DNS (`policy:8001`, `claims:8002`, etc.) and are not exposed publicly. `gateway` binds to `127.0.0.1:8000` by default (`GATEWAY_BIND`).
- **Automatic initialization & seeding**:
  - `postgres` initializes `policy_db` (`policy_svc`) and `billing_db` (`billing_svc`) on first boot.
  - `mongo` initializes `claims_db` (`claims_svc`) and `notify_db` (`notify_svc`) on first boot.
  - `policy` runs migrations and `python -m app.seed_plans` (15 plans, idempotent) before starting.
  - `rag` runs `python -m app.seed` (sample knowledge base + policy wordings, idempotent) before starting and persists `/data/rag.sqlite3` + `/data/blobs` in the `rag_data` volume.
  - `profile` and `security` persist SQLite stores in `profile_data` and `security_data` volumes.

---

## 1. Upload to GitHub (from your local machine)

Check your Git status and verify sensitive/generated files (`.env`, `.venv/`, `node_modules/`, `*.sqlite3`, `services/rag/blobs/`) are ignored before committing:

```bash
# Verify remote (already set to origin if initialized) and ignored files
git remote -v
git status

# Rename unborn branch to main if needed, stage, commit, and push
git branch -M main
git add .
git commit -m "Containerize insurance microservices for Docker deployment"
git push -u origin main
```

*(If `origin/main` on GitHub already has earlier unrelated commits from a previous push, inspect them with `git fetch origin` before deciding whether to merge or force-push.)*

---

## 2. Provision a Linux VM and install Docker (Ubuntu / Debian)

On your new VM (open inbound TCP port `80`—and `22` for SSH—in your cloud firewall/security group):

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git openssl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu \
  $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
  sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Allow your user to run docker without sudo (log out and back in afterward)
sudo usermod -aG docker "$USER"
newgrp docker

docker --version
docker compose version
```

*(For Debian, replace `/linux/ubuntu` with `/linux/debian` above.)*

---

## 3. Clone, configure secrets, and start the stack on the VM

```bash
git clone https://github.com/Prianshgangrade/InsurenceApp.git
cd InsurenceApp

cp .env.example .env
```

Generate required secrets and update `.env`:

```bash
# Generate random values for INTERNAL_API_KEY and JWT_SECRET:
echo "INTERNAL_API_KEY=$(openssl rand -hex 32)"
echo "JWT_SECRET=$(openssl rand -hex 32)"

# Generate a valid Fernet key for PII_ENCRYPTION_KEY using the profile image (no host Python packages needed):
docker compose build profile
docker compose run --rm --no-deps profile python -m app.keygen
```

Edit `.env` (`nano .env`) and paste those three values (plus optional Azure Storage / Microsoft Foundry credentials if you want cloud RAG models instead of local fallbacks, and set `CORS_ORIGIN=http://<YOUR_VM_PUBLIC_IP>` if accessing `:8000` directly).

> **Back up `PII_ENCRYPTION_KEY`**: losing it makes existing encrypted client profiles in `profile_data` unreadable.

Build and start all 13 containers:

```bash
docker compose up -d --build
```

Verify status and logs:

```bash
docker compose ps
curl -s http://localhost/api/v1/system/health   # requires admin token, or check gateway directly:
curl -s http://127.0.0.1:8000/health
docker compose logs -f gateway
```

Open `http://<YOUR_VM_PUBLIC_IP>/` in your browser and sign in:

| Role | Email | Password |
|---|---|---|
| Client | `alice@example.com` | `Client@123` |
| Admin | `admin@insure.local` | `Admin@123` |

---

## 4. Common operations on the VM

```bash
docker compose ps                  # check container health
docker compose logs -f <service>   # tail logs for one service (e.g., rag, policy, gateway)
docker compose up -d --build       # rebuild & roll updated containers after git pull
docker compose down                # stop containers (keeps DB & SQLite volumes)
docker compose down -v             # stop and WIPE all database & SQLite volumes
```
