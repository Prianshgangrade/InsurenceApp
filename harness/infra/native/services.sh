#!/usr/bin/env bash
# Run the backend services natively (no Docker). Needs the stores up first:
#   bash harness/infra/native/infra.sh start
#   bash harness/infra/native/services.sh start|stop|status
# Logs: C:\tools\logs\<service>.log. Each service gets only its own env (context/01 section 7).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
LOGS="${INFRA_ROOT:-/c/tools}/logs"; mkdir -p "$LOGS"
KEY=dev-internal-key
PG=postgresql+psycopg://
declare -A PORT=([gateway]=8000 [policy]=8001 [claims]=8002 [underwriting]=8003 [billing]=8004 [notify]=8005 [rag]=8006 [profile]=8007 [security]=8008 [agents]=8009)
ORDER=(notify underwriting billing policy claims rag profile security agents gateway)

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

start_one() {
  local s=$1 p=${PORT[$1]} dir="$REPO/services/$1"
  if port_open "$p"; then echo "[$s] already up on :$p"; return; fi
  local common=(PORT=$p INTERNAL_API_KEY=$KEY LOG_LEVEL=info)
  case $s in
    notify)       local env=("${common[@]}" NOTIFY_MONGO_URL="mongodb://notify_svc:notify_pw@localhost:27017/notify_db?authSource=notify_db") ;;
    underwriting) local env=("${common[@]}" UNDERWRITING_REDIS_URL=redis://localhost:6379/0) ;;
    billing)      local env=("${common[@]}" BILLING_DATABASE_URL="${PG}billing_svc:billing_pw@localhost:5433/billing_db" POLICY_SERVICE_URL=http://localhost:8001 CLAIMS_SERVICE_URL=http://localhost:8002 NOTIFY_SERVICE_URL=http://localhost:8005) ;;
    policy)       local env=("${common[@]}" POLICY_DATABASE_URL="${PG}policy_svc:policy_pw@localhost:5433/policy_db" UNDERWRITING_SERVICE_URL=http://localhost:8003 BILLING_SERVICE_URL=http://localhost:8004 NOTIFY_SERVICE_URL=http://localhost:8005) ;;
    rag)          local env=("${common[@]}" RAG_DATABASE_PATH=./rag.sqlite3 NOTIFY_SERVICE_URL=http://localhost:8005 POLICY_SERVICE_URL=http://localhost:8001 SECURITY_SERVICE_URL=http://localhost:8008 RAG_CONFIDENCE_THRESHOLD=0.35) ;;
    profile)      local env=("${common[@]}" PROFILE_DATABASE_PATH=./profile.sqlite3 NOTIFY_SERVICE_URL=http://localhost:8005) ;;  # PII_ENCRYPTION_KEY comes from services/profile/.env
    security)     local env=("${common[@]}" SECURITY_DATABASE_PATH=./security.sqlite3 NOTIFY_SERVICE_URL=http://localhost:8005) ;;
    agents)       local env=("${common[@]}" AGENTS_DATABASE_PATH=./agents.sqlite3 AGENTS_MAIL_DIR=./outbox AGENTS_POLL_SECONDS=60 POLICY_SERVICE_URL=http://localhost:8001 CLAIMS_SERVICE_URL=http://localhost:8002 BILLING_SERVICE_URL=http://localhost:8004 NOTIFY_SERVICE_URL=http://localhost:8005 RAG_SERVICE_URL=http://localhost:8006 SECURITY_SERVICE_URL=http://localhost:8008) ;;  # FOUNDRY_* come from services/agents/.env
    claims)       local env=("${common[@]}" CLAIMS_MONGO_URL="mongodb://claims_svc:claims_pw@localhost:27017/claims_db?authSource=claims_db" POLICY_SERVICE_URL=http://localhost:8001 BILLING_SERVICE_URL=http://localhost:8004 NOTIFY_SERVICE_URL=http://localhost:8005 RAG_SERVICE_URL=http://localhost:8006) ;;
    gateway)      local env=("${common[@]}" JWT_SECRET=dev-only-jwt-secret-change-me-0123456789 JWT_EXPIRES_IN_SECONDS=3600 CORS_ORIGIN=http://localhost:5173 SEED_USERS_FILE=./seed/users.json POLICY_SERVICE_URL=http://localhost:8001 CLAIMS_SERVICE_URL=http://localhost:8002 UNDERWRITING_SERVICE_URL=http://localhost:8003 BILLING_SERVICE_URL=http://localhost:8004 NOTIFY_SERVICE_URL=http://localhost:8005 RAG_SERVICE_URL=http://localhost:8006 PROFILE_SERVICE_URL=http://localhost:8007 SECURITY_SERVICE_URL=http://localhost:8008 AGENTS_SERVICE_URL=http://localhost:8009) ;;
  esac
  case $s in
    claims|gateway) local cmd=(npm start --silent) ;;
    *)              local cmd=("$dir/.venv/Scripts/python" -m app) ;;
  esac
  # policy: load the dummy plan catalog first (idempotent: existing plans are skipped)
  [ "$s" = policy ] && ( cd "$dir" && POLICY_DATABASE_URL="${PG}policy_svc:policy_pw@localhost:5433/policy_db" "$dir/.venv/Scripts/python" -m app.seed_plans >> "$LOGS/policy-seed.log" 2>&1 )
  # rag: load the sample knowledge base first (idempotent: already-stored versions are skipped)
  [ "$s" = rag ] && ( cd "$dir" && RAG_DATABASE_PATH=./rag.sqlite3 "$dir/.venv/Scripts/python" -m app.seed >> "$LOGS/rag-seed.log" 2>&1 )
  ( cd "$dir" && env "${env[@]}" nohup "${cmd[@]}" > "$LOGS/$s.log" 2>&1 & )
  for _ in $(seq 1 40); do port_open "$p" && { echo "[$s] up on :$p"; return; }; sleep 0.5; done
  echo "[$s] did NOT open :$p - see $LOGS/$s.log" >&2
}

status() { for s in "${ORDER[@]}"; do p=${PORT[$s]}; if port_open "$p"; then echo "$s UP :$p  $(curl -s -m 2 localhost:$p/health | head -c 120)"; else echo "$s DOWN :$p"; fi; done; }

stop() {
  for s in "${ORDER[@]}"; do
    pid=$(netstat -ano | grep -E ":${PORT[$s]} .*LISTENING" | awk '{print $5}' | head -1)
    [ -n "$pid" ] && taskkill //PID "$pid" //T //F >/dev/null 2>&1 && echo "[$s] stopped (pid $pid)"
  done
}

case "${1:-start}" in
  start) for s in "${ORDER[@]}"; do start_one "$s"; done; status ;;
  status) status ;;
  stop) stop ;;
  *) echo "usage: $0 start|stop|status" >&2; exit 2 ;;
esac
