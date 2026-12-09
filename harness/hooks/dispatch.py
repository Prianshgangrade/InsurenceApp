#!/usr/bin/env python3
"""Harness hook + helper dispatcher (stdlib only).

    python harness/hooks/dispatch.py <command>

Commands
  session-start     Claude Code SessionStart hook: print where the previous session stopped (stdout -> model context).
  post-edit         Claude Code PostToolUse hook (Edit|Write|MultiEdit): lint the edited file, validate features.json,
                    scan for database-per-service violations. Exit 2 + stderr = feedback the model must fix.
  stop              Claude Code Stop hook: if the active service has uncommitted changes, run its quality gate and
                    refuse to stop (exit 2) while it fails. Never loops: stop_hook_active => allow.
  status            Print passing/total per service and the next unpassed feature.
  sync-progress     Rewrite the AUTO block in harness/progress.md from features.json.
  check-features    Validate features.json (schema, unique ids, only `passes` changed vs git HEAD, passes=true => a
                    test mentioning the id exists).
  check-isolation   Static scan of services/*: forbidden store env vars, peers outside the call graph, cross-service imports.

Env: HARNESS_ROOT overrides the repo root (used by tests).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(os.environ.get("HARNESS_ROOT") or Path(__file__).resolve().parents[2])
FEATURES = ROOT / "harness" / "features.json"
PROGRESS = ROOT / "harness" / "progress.md"

SERVICES = {  # name -> (dir, language)
    "gateway": ("services/gateway", "node"), "policy": ("services/policy", "python"), "claims": ("services/claims", "node"),
    "underwriting": ("services/underwriting", "python"), "billing": ("services/billing", "python"),
    "notify": ("services/notify", "python"), "frontend": ("frontend", "node"), "rag": ("services/rag", "python"),
    "profile": ("services/profile", "python"), "security": ("services/security", "python"),
    "agents": ("services/agents", "python"),
}
BUILD_ORDER = ["infra", "notify", "underwriting", "policy", "billing", "claims", "gateway", "frontend", "rag", "profile", "security", "agents", "e2e"]
FEATURE_FIELDS = ["id", "service", "role", "description", "test_cmd", "passes"]
ROLES = {"CLIENT", "ADMIN", "SYSTEM"}
ID_RE = re.compile(r"^[A-Z][A-Z0-9]{1,3}-\d{3}$")
SKIP_DIRS = {"node_modules", ".venv", "venv", "dist", "build", "__pycache__", ".git", ".pytest_cache", ".ruff_cache", "coverage", ".mypy_cache"}

# database-per-service / call-graph rules (context/01 §4, §7)
STORE_VARS = {"POLICY_DATABASE_URL": "policy", "BILLING_DATABASE_URL": "billing", "CLAIMS_MONGO_URL": "claims",
              "NOTIFY_MONGO_URL": "notify", "UNDERWRITING_REDIS_URL": "underwriting", "RAG_DATABASE_PATH": "rag",
              "PROFILE_DATABASE_PATH": "profile", "SECURITY_DATABASE_PATH": "security",
              "AGENTS_DATABASE_PATH": "agents"}
PEER_VARS = {"POLICY": "policy", "CLAIMS": "claims", "UNDERWRITING": "underwriting", "BILLING": "billing", "NOTIFY": "notify",
             "RAG": "rag", "PROFILE": "profile", "SECURITY": "security", "AGENTS": "agents"}
ALLOWED_PEERS = {"gateway": {"policy", "claims", "underwriting", "billing", "notify", "rag", "profile", "security", "agents"}, "policy": {"underwriting", "billing", "notify"},
                 "claims": {"policy", "billing", "notify", "rag"}, "underwriting": set(), "billing": {"policy", "claims", "notify"},
                 "notify": set(), "frontend": set(), "rag": {"notify", "policy", "security"}, "profile": {"notify"}, "security": {"notify"},
                 "agents": {"policy", "claims", "billing", "notify", "rag", "security"}}
SRC_EXT = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".toml", ".env", ".example", ".md"}


# ------------------------------------------------------------------------------------------------ helpers
def load_features() -> dict:
    return json.loads(FEATURES.read_text(encoding="utf-8"))


def active_service() -> str | None:
    if not PROGRESS.exists():
        return None
    m = re.search(r"\*\*Service:\*\*\s*`?([a-z0-9_-]+)`?", PROGRESS.read_text(encoding="utf-8"))
    return m.group(1) if m and m.group(1) in SERVICES else None


def iter_files(base: Path):
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix in SRC_EXT or fn.startswith(".env"):
                try:
                    if p.stat().st_size <= 1_000_000:
                        yield p
                except OSError:
                    pass


def counts(features: list[dict]) -> dict[str, list[int]]:
    out: dict[str, list[int]] = {}
    for f in features:
        c = out.setdefault(f["service"], [0, 0])
        c[1] += 1
        c[0] += 1 if f["passes"] else 0
    return out


def next_feature(features: list[dict], prefer: str | None = None) -> dict | None:
    order = {s: i for i, s in enumerate(BUILD_ORDER)}
    todo = [f for f in features if not f["passes"]]
    if prefer:
        mine = [f for f in todo if f["service"] == prefer]
        if mine:
            return mine[0]
    return min(todo, key=lambda f: order.get(f["service"], 99), default=None)  # stable: first in file order wins


# ------------------------------------------------------------------------------------------------ check-features
def validate_features() -> list[str]:
    errs: list[str] = []
    try:
        doc = load_features()
    except (OSError, ValueError) as e:
        return [f"features.json unreadable/invalid JSON: {e}"]
    feats = doc.get("features")
    if not isinstance(doc.get("meta"), dict) or not isinstance(feats, list) or not feats:
        return ["features.json must be {meta: {...}, features: [...]} with a non-empty features list"]
    seen: set[str] = set()
    for i, f in enumerate(feats):
        where = f"features[{i}]"
        if not isinstance(f, dict) or list(f.keys()) != FEATURE_FIELDS:
            errs.append(f"{where}: fields must be exactly {FEATURE_FIELDS} in that order")
            continue
        fid = f["id"]
        where = f"{fid}"
        if not (isinstance(fid, str) and ID_RE.match(fid)):
            errs.append(f"{where}: id must match {ID_RE.pattern}")
        if fid in seen:
            errs.append(f"{where}: duplicate id")
        seen.add(fid)
        if f["role"] not in ROLES:
            errs.append(f"{where}: role must be one of {sorted(ROLES)}")
        if f["service"] not in SERVICES and f["service"] not in ("infra", "e2e"):
            errs.append(f"{where}: unknown service {f['service']!r}")
        for k in ("description", "test_cmd"):
            if not (isinstance(f[k], str) and f[k].strip()):
                errs.append(f"{where}: {k} must be a non-empty string")
        if not isinstance(f["passes"], bool):
            errs.append(f"{where}: passes must be a boolean")
    # immutability vs git HEAD: only `passes` may change
    try:
        r = subprocess.run(["git", "show", "HEAD:./harness/features.json"], cwd=ROOT, capture_output=True, timeout=20,
                           encoding="utf-8", errors="replace")  # explicit UTF-8: Windows default (cp1252) corrupts non-ASCII
        base = json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
    except (OSError, ValueError, subprocess.SubprocessError):
        base = None
    if base:
        if base.get("meta") != doc.get("meta"):
            errs.append("meta: changed vs git HEAD (only `passes` flags may change; propose edits to the human)")
        bfe, nfe = base.get("features", []), feats
        if [f.get("id") for f in bfe] != [f.get("id") for f in nfe]:
            errs.append("features: ids added/removed/reordered vs git HEAD (not allowed)")
        else:
            for b, n in zip(bfe, nfe):
                for k in FEATURE_FIELDS[:-1]:
                    if b.get(k) != n.get(k):
                        errs.append(f"{n.get('id')}: `{k}` changed vs git HEAD (only `passes` may change)")
    # passes=true requires a test that carries the id
    for f in feats:
        if not (isinstance(f, dict) and f.get("passes") is True):
            continue
        svc = f.get("service")
        if svc in SERVICES:
            base_dir = ROOT / SERVICES[svc][0]
            ids = {f["id"], f["id"].replace("-", "_")}
            if not base_dir.is_dir() or not any(any(i in p.read_text(encoding="utf-8", errors="ignore") for i in ids)
                                                for p in iter_files(base_dir) if p.suffix in (".py", ".ts", ".tsx", ".js", ".jsx")
                                                and ("test" in p.name.lower() or "tests" in p.parts or "__tests__" in p.parts)):
                errs.append(f"{f['id']}: passes=true but no test file under {SERVICES[svc][0]}/ mentions {f['id']} (name tests test_{f['id'].replace('-', '_')}_* or 'ID: ...')")
    return errs


# ------------------------------------------------------------------------------------------------ check-isolation
def scan_file(path: Path, svc: str) -> list[str]:
    if svc not in ALLOWED_PEERS:
        return []
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    rel = path.relative_to(ROOT).as_posix() if path.is_relative_to(ROOT) else str(path)
    out: list[str] = []
    for var, owner in STORE_VARS.items():
        if owner != svc and re.search(rf"\b{var}\b", text):
            out.append(f"{rel}: references {var} (store of '{owner}'); {svc} must never hold another service's DB connection (database-per-service)")
    for key in set(re.findall(r"\b([A-Z]+)_SERVICE_URL\b", text)):
        peer = PEER_VARS.get(key)
        if peer and peer != svc and peer not in ALLOWED_PEERS[svc]:
            out.append(f"{rel}: references {key}_SERVICE_URL but {svc} -> {peer} is not in the call graph (context/01 §4)")
    others = "|".join(s for s in SERVICES if s != svc and s != "frontend")
    if path.suffix in (".py", ".ts", ".js", ".tsx", ".mjs") and re.search(rf"(?:from|import|require\()\s*['\"]?\s*services[/\\.]({others})\b", text):
        out.append(f"{rel}: imports code from another service (services/<other>); services talk only over HTTP")
    return out


def check_isolation() -> list[str]:
    errs: list[str] = []
    for svc, (rel, _) in SERVICES.items():
        base = ROOT / rel
        if base.is_dir():
            for p in iter_files(base):
                errs += scan_file(p, svc)
    return errs


# ------------------------------------------------------------------------------------------------ status / progress
def status_text(features: list[dict]) -> str:
    c = counts(features)
    total = sum(v[1] for v in c.values())
    passing = sum(v[0] for v in c.values())
    lines = [f"Passing features: {passing} / {total}"]
    for s in BUILD_ORDER:
        if s in c:
            lines.append(f"  {s:<13} {c[s][0]:>3} / {c[s][1]:<3}")
    nf = next_feature(features, active_service())
    if nf:
        lines.append(f"Next unpassed feature: {nf['id']} [{nf['service']}/{nf['role']}] {nf['description']}")
        lines.append(f"  test_cmd: {nf['test_cmd']}")
    else:
        lines.append("All features pass.")
    return "\n".join(lines)


def sync_progress() -> bool:
    if not PROGRESS.exists():
        return False
    feats = load_features()["features"]
    c = counts(feats)
    total, passing = sum(v[1] for v in c.values()), sum(v[0] for v in c.values())
    rows = "\n".join(f"| {s} | {c[s][0]} | {c[s][1]} |" for s in BUILD_ORDER if s in c)
    nf = next_feature(feats, active_service())
    nxt = f"`{nf['id']}` ({nf['service']}) - {nf['description']}\n\n`{nf['test_cmd']}`" if nf else "All features pass."
    block = (f"<!-- AUTO:BEGIN (maintained by `python harness/hooks/dispatch.py sync-progress`; do not edit by hand) -->\n"
             f"**Passing features: {passing} / {total}**  (synced {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M')}Z)\n\n"
             f"| Service | Passing | Total |\n|---|---|---|\n{rows}\n\n**Next unpassed feature:** {nxt}\n"
             f"<!-- AUTO:END -->")
    text = PROGRESS.read_text(encoding="utf-8")
    new, n = re.subn(r"<!-- AUTO:BEGIN.*?<!-- AUTO:END -->", lambda _m: block, text, flags=re.S)
    if n == 0:
        return False
    if new != text:
        PROGRESS.write_text(new, encoding="utf-8", newline="\n")
    return True


# ------------------------------------------------------------------------------------------------ hooks
def read_hook_input() -> dict:
    try:
        data = sys.stdin.read()
        return json.loads(data) if data.strip() else {}
    except (OSError, ValueError):
        return {}


def run(cmd: list[str], cwd: Path, timeout: int = 90) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, encoding="utf-8", errors="replace")
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except FileNotFoundError:
        return 127, f"command not found: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"timed out after {timeout}s: {' '.join(cmd)}"


def find_bash() -> str | None:
    """A real bash. On Windows, `bash` on PATH is often the WSL launcher (System32\\bash.exe), which cannot run the
    gate; prefer Git for Windows' bash, located relative to git.exe."""
    git = shutil.which("git")
    if git:
        root = Path(git).resolve().parent.parent  # ...\Git\cmd\git.exe -> ...\Git
        for candidate in (root / "bin" / "bash.exe", root / "usr" / "bin" / "bash.exe"):
            if candidate.is_file():
                return str(candidate)
    found = shutil.which("bash")
    return None if found is None or "system32" in found.lower() else found


def cmd_session_start() -> int:
    try:
        feats = load_features()["features"]
    except (OSError, ValueError) as e:
        print(f"[harness] features.json unreadable: {e}")
        return 0
    act = active_service()
    print("[harness] Resuming the Insurance Microservices build. Before coding: read CLAUDE.md, harness/progress.md and the context/ file for the area you touch.")
    print(f"[harness] Active service: {act or '(none set in progress.md)'}")
    print(status_text(feats))
    if PROGRESS.exists():
        txt = PROGRESS.read_text(encoding="utf-8")
        m = re.search(r"## Blockers\s*\n(.*?)(?=\n## )", txt, re.S)
        if m and m.group(1).strip() and "(none)" not in m.group(1):
            print("Blockers recorded in progress.md:\n" + m.group(1).strip())
    print("[harness] Rules: one service at a time; flip `passes` only after its test_cmd exits 0; never edit context/ to match code; "
          "money is whole INR rupees (*_inr); finish by updating harness/progress.md.")
    return 0


def cmd_post_edit() -> int:
    data = read_hook_input()
    ti = data.get("tool_input") or {}
    fp = ti.get("file_path") or (data.get("tool_response") or {}).get("filePath") or ""
    if not fp:
        return 0
    path = Path(fp)
    path = path if path.is_absolute() else ROOT / path
    try:
        rel = path.resolve().relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return 0
    if rel == "harness/features.json":
        errs = validate_features()
        if errs:
            print("features.json violates the harness rules:\n  - " + "\n  - ".join(errs[:20]), file=sys.stderr)
            return 2
        sync_progress()
        return 0
    svc = next((s for s, (d, _) in SERVICES.items() if rel == d or rel.startswith(d + "/")), None)
    if not svc or not path.is_file():
        return 0
    problems = scan_file(path, svc)
    if problems:
        print("Database-per-service / call-graph violation:\n  - " + "\n  - ".join(problems), file=sys.stderr)
        return 2
    base, lang = ROOT / SERVICES[svc][0], SERVICES[svc][1]
    if lang == "python" and path.suffix == ".py":
        rc, out = run([sys.executable, "-m", "ruff", "check", "--quiet", str(path)], base)
        if rc != 0 and "No module named ruff" not in out:
            print(f"ruff found problems in {rel} (fix them):\n{out.strip()}", file=sys.stderr)
            return 2
    elif lang == "node" and path.suffix in (".ts", ".tsx", ".js", ".jsx") and (base / "node_modules" / ".bin").is_dir():
        npx = shutil.which("npx")
        if npx:
            rc, out = run([npx, "--no-install", "eslint", str(path)], base)
            if rc != 0 and "command not found" not in out and "could not determine executable" not in out:
                print(f"eslint found problems in {rel} (fix them):\n{out.strip()[-3000:]}", file=sys.stderr)
                return 2
    return 0


def cmd_stop() -> int:
    data = read_hook_input()
    if data.get("stop_hook_active"):
        return 0
    svc = active_service()
    if not svc:
        return 0
    base = ROOT / SERVICES[svc][0]
    if not base.is_dir():
        return 0
    rc, out = run(["git", "status", "--porcelain", "--", str(base)], ROOT, timeout=20)
    if rc != 0 or not out.strip():
        return 0  # nothing changed in the active service (or not a git repo): don't nag
    bash = find_bash()
    if not bash:
        return 0
    rc, out = run([bash, "harness/quality_gate.sh", svc, "--quick"], ROOT, timeout=270)
    if rc != 0:
        tail = "\n".join(out.strip().splitlines()[-60:])
        print(f"Quality gate FAILED for '{svc}' - fix before finishing (lint + unit tests must pass):\n{tail}", file=sys.stderr)
        return 2
    return 0


def cmd_status() -> int:
    print(status_text(load_features()["features"]))
    return 0


def main() -> int:
    for stream in (sys.stdout, sys.stderr):  # hook output is read as UTF-8; Windows defaults to cp1252
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError):
            pass
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "session-start":
        return cmd_session_start()
    if cmd == "post-edit":
        return cmd_post_edit()
    if cmd == "stop":
        return cmd_stop()
    if cmd == "status":
        return cmd_status()
    if cmd == "sync-progress":
        ok = sync_progress()
        print("progress.md synced" if ok else "progress.md missing or has no AUTO block")
        return 0 if ok else 1
    if cmd == "check-features":
        errs = validate_features()
        print("features.json OK" if not errs else "features.json INVALID:\n  - " + "\n  - ".join(errs))
        return 1 if errs else 0
    if cmd == "check-isolation":
        errs = check_isolation()
        print("isolation OK (no cross-service store/peer/import violations)" if not errs else "ISOLATION VIOLATIONS:\n  - " + "\n  - ".join(errs))
        return 1 if errs else 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
