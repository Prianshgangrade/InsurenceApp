#!/usr/bin/env bash
# Native (no-Docker) backing stores for local dev on Windows. Same databases, logins and passwords as
# docker-compose.infra.yml; only difference: PostgreSQL listens on 5433 (5432 is taken by a machine-wide
# PostgreSQL 16 that this project does not own — progress.md blocker 2).
#
#   bash harness/infra/native/infra.sh start    # init on first run, then start all three (idempotent)
#   bash harness/infra/native/infra.sh status
#   bash harness/infra/native/infra.sh stop
#   bash harness/infra/native/infra.sh wipe     # stop + delete data dirs (fresh DBs next start)
#
# Binaries: C:\tools\mongodb (MongoDB 7.0.15 zip), C:\tools\redis (Redis 5.0.14.1 for Windows),
#           PostgreSQL 16 from "C:\Program Files\PostgreSQL\16\bin" (only its binaries; own data dir).
set -euo pipefail

ROOT="${INFRA_ROOT:-/c/tools}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PGBIN="/c/Program Files/PostgreSQL/16/bin"
PGDATA="$ROOT/pgdata"; PGPORT=5433
MONGOBIN="$(ls -d "$ROOT"/mongodb/*/bin | head -1)"; MONGODATA="$ROOT/mongodata"; MONGOPORT=27017
REDISBIN="$ROOT/redis"; REDISPORT=6379
PG_ADMIN_PW="postgres_admin_pw"; MONGO_ROOT_PW="mongo_admin_pw"
PY="$REPO/services/notify/.venv/Scripts/python"   # has pymongo; used to create Mongo users (no mongosh needed)

winpath() { cygpath -w "$1"; }
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
wait_port() { for _ in $(seq 1 60); do port_open "$1" && return 0; sleep 0.5; done; echo "port $1 did not open" >&2; return 1; }
detach() { powershell.exe -NoProfile -Command "Start-Process -WindowStyle Hidden -FilePath '$1' -ArgumentList '$2'" ; }

pg_start() {
  if [ ! -f "$PGDATA/PG_VERSION" ]; then
    echo "[postgres] initdb $PGDATA"
    printf '%s' "$PG_ADMIN_PW" > "$ROOT/.pgpw"
    "$PGBIN/initdb.exe" -D "$(winpath "$PGDATA")" -U postgres --auth=scram-sha-256 --pwfile="$(winpath "$ROOT/.pgpw")" -E UTF8 >/dev/null
    rm -f "$ROOT/.pgpw"; FRESH_PG=1
  fi
  if port_open $PGPORT; then echo "[postgres] already up on :$PGPORT"; else
    "$PGBIN/pg_ctl.exe" -D "$(winpath "$PGDATA")" -o "-p $PGPORT -c listen_addresses=localhost" -l "$(winpath "$ROOT/pg.log")" start >/dev/null
    wait_port $PGPORT; echo "[postgres] up on :$PGPORT"
  fi
  if [ "${FRESH_PG:-0}" = 1 ]; then
    PGPASSWORD="$PG_ADMIN_PW" "$PGBIN/psql.exe" -h localhost -p $PGPORT -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
      -f "$(winpath "$REPO/harness/infra/postgres/init/01-roles-and-databases.sql")"
    echo "[postgres] roles + databases created"
  fi
}

mongo_start() {
  mkdir -p "$MONGODATA"
  if port_open $MONGOPORT; then echo "[mongo] already up on :$MONGOPORT"; else
    # paths under $ROOT must not contain spaces (they are passed unquoted through Start-Process)
    detach "$(winpath "$MONGOBIN/mongod.exe")" "--dbpath $(winpath "$MONGODATA") --port $MONGOPORT --bind_ip 127.0.0.1 --auth --logpath $(winpath "$ROOT/mongod.log")"
    wait_port $MONGOPORT; echo "[mongo] up on :$MONGOPORT"
  fi
  # Idempotent user bootstrap (localhost exception creates root on an empty instance), mirroring
  # harness/infra/mongo/init/01-users.js.
  "$PY" - "$MONGO_ROOT_PW" <<'EOF'
import sys
from pymongo import MongoClient
from pymongo.errors import OperationFailure
pw = sys.argv[1]
c = MongoClient("mongodb://127.0.0.1:27017", serverSelectionTimeoutMS=5000)
try:
    c.admin.command("createUser", "root", pwd=pw, roles=["root"]); print("[mongo] root user created")
except OperationFailure:
    pass
c = MongoClient(f"mongodb://root:{pw}@127.0.0.1:27017/?authSource=admin", serverSelectionTimeoutMS=5000)
for db, user, upw in (("claims_db", "claims_svc", "claims_pw"), ("notify_db", "notify_svc", "notify_pw")):
    if not c[db].command("usersInfo", user)["users"]:
        c[db].command("createUser", user, pwd=upw, roles=[{"role": "readWrite", "db": db}]); print(f"[mongo] {user} created")
EOF
}

redis_start() {
  if port_open $REDISPORT; then echo "[redis] already up on :$REDISPORT"; else
    printf 'port %s\nbind 127.0.0.1\nsave ""\nappendonly no\n' "$REDISPORT" > "$ROOT/redis-local.conf"
    detach "$(winpath "$REDISBIN/redis-server.exe")" "$(winpath "$ROOT/redis-local.conf")"
    wait_port $REDISPORT; echo "[redis] up on :$REDISPORT"
  fi
}

status() {
  for p in "postgres:$PGPORT" "mongo:$MONGOPORT" "redis:$REDISPORT"; do
    if port_open "${p#*:}"; then echo "${p%%:*} UP (:${p#*:})"; else echo "${p%%:*} DOWN (:${p#*:})"; fi
  done
}

stop() {
  "$PGBIN/pg_ctl.exe" -D "$(winpath "$PGDATA")" stop -m fast >/dev/null 2>&1 && echo "[postgres] stopped" || true
  taskkill //F //IM mongod.exe >/dev/null 2>&1 && echo "[mongo] stopped" || true
  taskkill //F //IM redis-server.exe >/dev/null 2>&1 && echo "[redis] stopped" || true
}

case "${1:-start}" in
  start) pg_start; mongo_start; redis_start; status ;;
  status) status ;;
  stop) stop ;;
  wipe) stop; sleep 1; rm -rf "$PGDATA" "$MONGODATA"; echo "data wiped" ;;
  *) echo "usage: $0 start|status|stop|wipe" >&2; exit 2 ;;
esac
