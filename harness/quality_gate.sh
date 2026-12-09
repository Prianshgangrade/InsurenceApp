#!/usr/bin/env bash
# Quality gate: lint + unit tests per language, plus harness integrity checks.
#
#   bash harness/quality_gate.sh [TARGET] [--quick] [--lint-only] [--test-only] [--strict]
#
#   TARGET   all (default) | harness | notify | underwriting | policy | billing | claims | gateway | frontend | rag | profile | security | agents
#   --quick  skip slow steps (frontend production build). Used by the Stop hook.
#   --strict a service/frontend directory that does not exist yet counts as FAIL (use for the final E2E-012 run).
#
# Per language (no Go in this project - Billing and Notify are Python, see CLAUDE.md):
#   Python (policy underwriting billing notify rag): ruff check . ; ruff format --check . ; pytest -q   (uses ./.venv if present)
#   Node/TS (gateway claims frontend)          : npm run lint ; npm run typecheck ; npm test [; npm run build]
#       every Node project must define the npm scripts lint, typecheck, test (test = non-watch vitest run).
#
# Exit code: 0 = everything PASS/SKIP, 1 = at least one FAIL.
set -u
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
ROOT="$(pwd)"

TARGET="all"; QUICK=""; LINT_ONLY=""; TEST_ONLY=""; STRICT=""
for a in "$@"; do
  case "$a" in
    --quick) QUICK=1 ;; --lint-only) LINT_ONLY=1 ;; --test-only) TEST_ONLY=1 ;; --strict) STRICT=1 ;;
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) echo "unknown option $a"; exit 2 ;;
    *) TARGET="$a" ;;
  esac
done

PYTHON="$(command -v python || command -v python3 || echo python)"
FAILS=0
SUMMARY=""

record() { # status name detail
  SUMMARY="${SUMMARY}$(printf '%-5s %-34s %s' "$1" "$2" "${3:-}")"$'\n'
  [ "$1" = "FAIL" ] && FAILS=$((FAILS + 1))
  return 0
}

step() { # name dir cmd...
  local name="$1" dir="$2"; shift 2
  local out; out="$(mktemp)"
  if ( cd "$dir" && "$@" ) >"$out" 2>&1; then
    record PASS "$name"
  else
    record FAIL "$name" "(exit $?)"
    echo "---- FAILED: $name ----"; tail -n 40 "$out"; echo "-----------------------"
  fi
  rm -f "$out"
}

missing() { # name dir  -> SKIP or FAIL(strict)
  if [ -n "$STRICT" ]; then record FAIL "$1" "directory $2 does not exist (--strict)"; else record SKIP "$1" "not built yet"; fi
}

gate_python() {
  local svc="$1" dir="services/$1" py="$PYTHON"
  [ -d "$dir" ] || { missing "$svc" "$dir"; return; }
  [ -x "$dir/.venv/Scripts/python.exe" ] && py="$ROOT/$dir/.venv/Scripts/python.exe"
  [ -x "$dir/.venv/bin/python" ] && py="$ROOT/$dir/.venv/bin/python"
  if [ -z "$TEST_ONLY" ]; then
    step "$svc: ruff check" "$dir" "$py" -m ruff check .
    step "$svc: ruff format --check" "$dir" "$py" -m ruff format --check .
  fi
  if [ -z "$LINT_ONLY" ]; then
    if [ -d "$dir/tests" ]; then step "$svc: pytest" "$dir" "$py" -m pytest -q
    else record FAIL "$svc: pytest" "no tests/ directory"; fi
  fi
}

has_script() { ( cd "$1" && node -e "process.exit((require('./package.json').scripts||{})['$2']?0:1)" ) 2>/dev/null; }

gate_node() { # name dir
  local name="$1" dir="$2"
  [ -d "$dir" ] || { missing "$name" "$dir"; return; }
  [ -f "$dir/package.json" ] || { record FAIL "$name" "missing package.json"; return; }
  [ -d "$dir/node_modules" ] || { record FAIL "$name" "node_modules missing: run npm install in $dir"; return; }
  local scripts=""
  [ -z "$TEST_ONLY" ] && scripts="lint typecheck"
  [ -z "$LINT_ONLY" ] && scripts="$scripts test"
  [ "$name" = "frontend" ] && [ -z "$QUICK" ] && [ -z "$LINT_ONLY" ] && scripts="$scripts build"
  local s
  for s in $scripts; do
    if has_script "$dir" "$s"; then
      step "$name: npm run $s" "$dir" env CI=true npm run --silent "$s"
    else
      record FAIL "$name: npm run $s" "script '$s' missing in package.json"
    fi
  done
}

gate_harness() {
  step "harness: features.json" . "$PYTHON" harness/hooks/dispatch.py check-features
  step "harness: db isolation scan" . "$PYTHON" harness/hooks/dispatch.py check-isolation
  step "harness: py_compile" . "$PYTHON" -m py_compile harness/verify_local.py harness/hooks/dispatch.py
  step "harness: verify_local self-test" . "$PYTHON" harness/verify_local.py --self-test
  step "harness: bash -n quality_gate" . bash -n harness/quality_gate.sh
  if command -v docker >/dev/null 2>&1; then
    step "harness: compose config" . docker compose -f docker-compose.infra.yml config -q
  else
    record SKIP "harness: compose config" "docker not installed"
  fi
}

case "$TARGET" in
  all)
    gate_harness
    for s in notify underwriting policy billing rag profile security agents; do gate_python "$s"; done
    gate_node claims services/claims; gate_node gateway services/gateway; gate_node frontend frontend ;;
  harness) gate_harness ;;
  notify|underwriting|policy|billing|rag|profile|security|agents) gate_python "$TARGET" ;;
  claims|gateway) gate_node "$TARGET" "services/$TARGET" ;;
  frontend) gate_node frontend frontend ;;
  *) echo "unknown target '$TARGET'"; exit 2 ;;
esac

echo
echo "=== quality gate: $TARGET ==="
printf '%s' "$SUMMARY"
if [ "$FAILS" -gt 0 ]; then echo "RESULT: FAIL ($FAILS failing step(s))"; exit 1; fi
echo "RESULT: OK"
exit 0
