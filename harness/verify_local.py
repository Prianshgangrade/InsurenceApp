#!/usr/bin/env python3
"""verify_local.py - health, contract and end-to-end verification of the local Insurance stack.

Ground truth: context/02-api-contracts.md (shapes, status/error codes), 03 (keys), 04 (formula, state
machines, RBAC). Requires only `httpx` (pip install httpx). Talks to the real services on localhost.

    python harness/verify_local.py                       # everything (health + contract + journeys)
    python harness/verify_local.py --suite health        # only GET /health on ports 8000-8005
    python harness/verify_local.py --only "journey.*"    # glob on check ids (repeatable); deps run automatically
    python harness/verify_local.py --service policy      # checks whose primary service is policy
    python harness/verify_local.py --list                # list check ids
    python harness/verify_local.py --self-test           # validate this script's schemas/vectors (no stack needed)

Exit code: 0 all selected checks passed | 1 at least one contract/journey check FAILED (with a diff)
           | 2 nothing failed but some checks were BLOCKED (service down / dependency failed; see --allow-blocked).

Notes
- Signup is not part of this design (gateway has seeded users, 03 §1): the CLIENT journey starts at login.
- Each run creates new quotes/policies/claims. Use a fresh infra (`down -v`) for reproducible totals.
- Env: VERIFY_HOST (default localhost), INTERNAL_API_KEY (default dev-internal-key), JWT_SECRET (only used to
  forge an expired token for the JWT check).
"""
from __future__ import annotations

import argparse
import base64
import fnmatch
import hashlib
import hmac
import json
import os
import re
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

import httpx

HOST = os.environ.get("VERIFY_HOST", "localhost")
INTERNAL_KEY = os.environ.get("INTERNAL_API_KEY", "dev-internal-key")
JWT_SECRET = os.environ.get("JWT_SECRET", "dev-only-jwt-secret-change-me-0123456789")
PORTS = {"gateway": 8000, "policy": 8001, "claims": 8002, "underwriting": 8003, "billing": 8004, "notify": 8005}
ALL = tuple(PORTS)
SECT = chr(167)  # section sign: printed as "sec " so Windows consoles stay ASCII-clean
HEALTH_CHECKS = {"gateway": [], "policy": ["postgres"], "claims": ["mongo"],
                 "underwriting": ["redis"], "billing": ["postgres"], "notify": ["mongo"]}

# Seed users (context/03 §1)
USERS = {
    "admin": {"email": "admin@insure.local", "password": "Admin@123", "id": "00000000-0000-4000-8000-000000000001", "role": "ADMIN"},
    "alice": {"email": "alice@example.com", "password": "Client@123", "id": "00000000-0000-4000-8000-0000000000a1", "role": "CLIENT"},
    "bob": {"email": "bob@example.com", "password": "Client@123", "id": "00000000-0000-4000-8000-0000000000a2", "role": "CLIENT"},
    "carol": {"email": "carol@example.com", "password": "Client@123", "id": "00000000-0000-4000-8000-0000000000a3", "role": "CLIENT"},
}

# ----------------------------------------------------------------------------------------------------------
# Schema DSL: a spec is f(value, path, out) appending "path: expected X, got Y" diffs to `out`.
# ----------------------------------------------------------------------------------------------------------
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
DT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _short(v: Any, n: int = 90) -> str:
    s = repr(v) if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)
    return s if len(s) <= n else s[: n - 3] + "..."


def _bad(out: list, path: str, expected: str, got: Any) -> None:
    out.append(f"{path}: expected {expected}, got {_short(got)}")


def _isint(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def T_UUID(v, p, o):
    if not (isinstance(v, str) and UUID_RE.match(v)):
        _bad(o, p, "UUIDv4 string (lowercase)", v)


def T_DT(v, p, o):
    if not (isinstance(v, str) and DT_RE.match(v)):
        _bad(o, p, "ISO-8601 UTC datetime with ms and Z (2026-12-01T10:15:30.123Z)", v)


def T_DATE(v, p, o):
    if not (isinstance(v, str) and DATE_RE.match(v)):
        _bad(o, p, "date YYYY-MM-DD", v)


def T_BOOL(v, p, o):
    if not isinstance(v, bool):
        _bad(o, p, "boolean", v)


def T_ANY(v, p, o):
    return None


def T_DICT(v, p, o):
    if not isinstance(v, dict):
        _bad(o, p, "object", v)


def _rng(lo, hi) -> str:
    return "" if lo is None and hi is None else f" in [{'' if lo is None else lo}..{'' if hi is None else hi}]"


def integer(lo=None, hi=None):
    def f(v, p, o):
        if not (_isint(v) and (lo is None or v >= lo) and (hi is None or v <= hi)):
            _bad(o, p, "integer" + _rng(lo, hi), v)
    return f


def number(lo=None, hi=None):
    def f(v, p, o):
        if not (isinstance(v, (int, float)) and not isinstance(v, bool) and (lo is None or v >= lo) and (hi is None or v <= hi)):
            _bad(o, p, "number" + _rng(lo, hi), v)
    return f


def string(min_len=0, max_len=None, pattern=None):
    rx = re.compile(pattern) if pattern else None

    def f(v, p, o):
        ok = isinstance(v, str) and len(v) >= min_len and (max_len is None or len(v) <= max_len) and (rx is None or rx.search(v))
        if not ok:
            _bad(o, p, f"string(len {min_len}..{max_len if max_len is not None else 'inf'}{', /' + pattern + '/' if pattern else ''})", v)
    return f


def enum(*vals):
    def f(v, p, o):
        if v not in vals or isinstance(v, bool):
            _bad(o, p, "one of " + "|".join(map(str, vals)), v)
    return f


def lit(val):
    def f(v, p, o):
        if v != val or type(v) is not type(val):
            _bad(o, p, repr(val), v)
    return f


def nullable(spec):
    def f(v, p, o):
        if v is not None:
            spec(v, p, o)
    return f


def arr(spec):
    def f(v, p, o):
        if not isinstance(v, list):
            return _bad(o, p, "array", v)
        for i, item in enumerate(v):
            spec(item, f"{p}[{i}]", o)
    return f


def obj(fields: dict, optional=()):
    def f(v, p, o):
        if not isinstance(v, dict):
            return _bad(o, p, "object", v)
        for k, spec in fields.items():
            if k not in v:
                if k not in optional:
                    o.append(f"{p}.{k}: missing required key")
                continue
            spec(v[k], f"{p}.{k}", o)
        extra = sorted(set(v) - set(fields))
        if extra:
            o.append(f"{p}: unexpected key(s) not in contract: {', '.join(extra)}")
    return f


def one_of(*specs):
    def f(v, p, o):
        best = None
        for s in specs:
            d: list = []
            s(v, p, d)
            if not d:
                return
            if best is None or len(d) < len(best):
                best = d
        o.append(f"{p}: matches none of {len(specs)} allowed shapes; closest diff:")
        o.extend("    " + x for x in (best or []))
    return f


def page(item):
    return obj({"items": arr(item), "page": integer(1), "page_size": integer(1, 100), "total": integer(0)})


# ---- shared enums / money -----------------------------------------------------------------------------------
INR = integer(0)
PRODUCT = enum("AUTO", "HEALTH", "HOME")
TIER = enum("LOW", "MEDIUM", "HIGH", "VERY_HIGH")
ROLE = enum("CLIENT", "ADMIN")
CLAIM_STATUS = enum("SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "PAID")
CLAIM_STATUSES = ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "PAID"]
POLICY_STATUSES = ["PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED"]

# ---- gateway ------------------------------------------------------------------------------------------------
def health(service):
    return obj({"service": lit(service), "status": lit("UP"), "version": lit("1.0.0"), "time": T_DT,
                "checks": obj({k: lit("UP") for k in HEALTH_CHECKS[service]})})


USER = obj({"id": T_UUID, "email": string(3), "full_name": string(1), "role": ROLE})
AUTH_TOKEN = obj({"access_token": string(10), "token_type": lit("Bearer"), "expires_in": lit(3600), "user": USER})
SYSTEM_HEALTH = obj({"status": enum("UP", "DEGRADED"), "checked_at": T_DT,
                     "services": arr(obj({"name": enum(*ALL), "port": integer(1, 65535),
                                          "status": enum("UP", "DOWN"), "latency_ms": number(0)}))})
ERROR = obj({"error": obj({"code": string(1, pattern=r"^[A-Z][A-Z0-9_]*$"), "message": string(1),
                           "details": arr(obj({"field": string(), "issue": string(1)}))}, optional=("details",))})

# ---- policy -------------------------------------------------------------------------------------------------
RISK_ATTRS = one_of(
    obj({"vehicle_age_years": integer(0, 30), "annual_mileage": integer(0, 100000)}),
    obj({"smoker": T_BOOL, "bmi": number(10.0, 60.0)}),
    obj({"property_age_years": integer(0, 200), "flood_zone": T_BOOL}),
)
QUOTE_INPUT = {"product_type": PRODUCT, "applicant_age": integer(18, 99), "prior_claims_count": integer(0, 10),
               "coverage_amount_inr": INR, "deductible_inr": INR, "risk_attributes": RISK_ATTRS}
QUOTE = obj({**QUOTE_INPUT, "id": T_UUID, "owner_user_id": T_UUID, "status": enum("QUOTED", "DECLINED", "CONVERTED", "EXPIRED"),
             "assessment_id": T_UUID, "risk_score": integer(0, 100), "risk_tier": TIER, "decision": enum("APPROVED", "DECLINED"),
             "annual_premium_inr": nullable(integer(1)), "currency": lit("INR"), "expires_at": T_DT, "created_at": T_DT})
POLICY = obj({"id": T_UUID, "policy_number": string(1, pattern=r"^POL-[0-9A-F]{8}$"), "owner_user_id": T_UUID, "quote_id": T_UUID,
              "product_type": PRODUCT, "status": enum(*POLICY_STATUSES), "coverage_amount_inr": INR, "deductible_inr": INR,
              "annual_premium_inr": integer(1), "currency": lit("INR"), "risk_score": integer(0, 100), "risk_tier": TIER,
              "start_date": nullable(T_DATE), "end_date": nullable(T_DATE), "invoice_id": T_UUID,
              "cancelled_at": nullable(T_DT), "cancel_reason": nullable(string()), "created_at": T_DT, "updated_at": T_DT})
COVERAGE = obj({"policy_id": T_UUID, "owner_user_id": T_UUID, "product_type": PRODUCT, "status": enum(*POLICY_STATUSES),
                "covered": T_BOOL, "reason": nullable(enum("POLICY_NOT_ACTIVE", "INCIDENT_OUTSIDE_COVERAGE_PERIOD")),
                "coverage_amount_inr": INR, "deductible_inr": INR, "start_date": nullable(T_DATE), "end_date": nullable(T_DATE)})
POLICY_STATS = obj({"total": integer(0), "by_status": obj({k: integer(0) for k in POLICY_STATUSES}),
                    "by_product": obj({"AUTO": integer(0), "HEALTH": integer(0), "HOME": integer(0)}),
                    "active_premium_total_inr": INR})

# ---- underwriting -------------------------------------------------------------------------------------------
FACTOR_CODES = ["BASE", "AGE", "PRIOR_CLAIMS", "VEHICLE_AGE", "ANNUAL_MILEAGE", "SMOKER", "BMI", "PROPERTY_AGE", "FLOOD_ZONE"]
ASSESSMENT = obj({"id": T_UUID, "requested_by_user_id": T_UUID, "input": obj(QUOTE_INPUT), "risk_score": integer(0, 100),
                  "risk_tier": TIER, "decision": enum("APPROVED", "DECLINED"),
                  "factors": arr(obj({"code": enum(*FACTOR_CODES), "points": integer(0, 30)})),
                  "annual_premium_inr": nullable(integer(1)),
                  "premium_breakdown": nullable(obj({"base_rate_bps": integer(1), "tier_multiplier_bps": integer(1),
                                                     "deductible_factor_bps": integer(1)})),
                  "created_at": T_DT})

# ---- claims -------------------------------------------------------------------------------------------------
CLAIM = obj({"id": T_UUID, "claim_number": string(1, pattern=r"^CLM-[0-9A-F]{8}$"), "policy_id": T_UUID, "owner_user_id": T_UUID,
             "status": CLAIM_STATUS, "claim_type": enum("ACCIDENT", "THEFT", "DAMAGE", "MEDICAL", "OTHER"), "incident_date": T_DATE,
             "description": string(10, 2000), "claimed_amount_inr": integer(1), "approved_amount_inr": nullable(INR),
             "rejection_reason": nullable(string()), "reviewer_user_id": nullable(T_UUID), "payout_id": nullable(T_UUID),
             "submission_id": nullable(T_UUID),  # context/02 sec 4: the claim-documents submission linked at filing
             "policy_snapshot": obj({"product_type": PRODUCT, "coverage_amount_inr": INR, "deductible_inr": INR}),
             "status_history": arr(obj({"status": CLAIM_STATUS, "changed_at": T_DT, "changed_by_user_id": nullable(T_UUID),
                                        "note": nullable(string())})),
             "created_at": T_DT, "updated_at": T_DT})
CLAIM_STATS = obj({"total": integer(0), "by_status": obj({k: integer(0) for k in CLAIM_STATUSES}), "total_claimed_inr": INR,
                   "total_approved_inr": INR, "total_paid_inr": INR})

# ---- billing ------------------------------------------------------------------------------------------------
INVOICE = obj({"id": T_UUID, "invoice_number": string(1, pattern=r"^INV-[0-9A-F]{8}$"), "policy_id": T_UUID, "owner_user_id": T_UUID,
               "amount_inr": integer(1), "currency": lit("INR"), "status": enum("OPEN", "PAID", "VOID"), "due_date": T_DATE,
               "paid_at": nullable(T_DT), "policy_synced": T_BOOL, "created_at": T_DT})
PAYMENT = obj({"id": T_UUID, "invoice_id": T_UUID, "amount_inr": integer(1), "status": enum("SUCCEEDED", "FAILED"),
               "failure_code": nullable(string()), "created_at": T_DT})
PAY_RESPONSE = obj({"invoice": INVOICE, "payment": PAYMENT})
PAYOUT = obj({"id": T_UUID, "payout_number": string(1, pattern=r"^PAY-[0-9A-F]{8}$"), "claim_id": T_UUID, "policy_id": T_UUID,
              "owner_user_id": T_UUID, "amount_inr": integer(1), "currency": lit("INR"), "status": enum("PENDING", "PAID"),
              "paid_at": nullable(T_DT), "claim_synced": T_BOOL, "created_at": T_DT})
LEDGER_ENTRY = obj({"id": T_UUID, "seq": integer(1), "txn_id": T_UUID, "account": enum("CASH", "PREMIUM_REVENUE", "CLAIMS_EXPENSE"),
                    "direction": enum("DEBIT", "CREDIT"), "amount_inr": integer(1), "ref_type": enum("INVOICE", "PAYOUT"),
                    "ref_id": T_UUID, "created_at": T_DT})
BILLING_SUMMARY = obj({"premiums_collected_inr": INR, "claims_paid_inr": INR, "pending_payouts_inr": INR,
                       "open_invoices_inr": INR, "net_position_inr": integer()})

# ---- notify -------------------------------------------------------------------------------------------------
ENTITY = enum("USER", "QUOTE", "POLICY", "CLAIM", "INVOICE", "PAYMENT", "PAYOUT")
EVENT_ACK = obj({"audit_event_id": T_UUID, "notification_id": nullable(T_UUID)})
AUDIT_EVENT = obj({"id": T_UUID, "event_type": string(3), "actor_user_id": nullable(T_UUID),
                   "actor_role": enum("CLIENT", "ADMIN", "SYSTEM", "ANONYMOUS"), "entity_type": ENTITY, "entity_id": nullable(T_UUID),
                   "summary": string(1, 300), "data": T_DICT, "request_id": nullable(string(1)), "created_at": T_DT})
NOTIFICATION = obj({"id": T_UUID, "user_id": T_UUID, "event_type": string(3), "title": string(1, 100), "message": string(1, 500),
                    "entity_type": ENTITY, "entity_id": nullable(T_UUID), "read": T_BOOL, "read_at": nullable(T_DT), "created_at": T_DT})


def notif_page(item):
    return obj({"items": arr(item), "page": integer(1), "page_size": integer(1, 100), "total": integer(0), "unread_count": integer(0)})


# ----------------------------------------------------------------------------------------------------------
# Cross-cutting contract rules applied to EVERY JSON response body (the "same shape in every language" guard)
# ----------------------------------------------------------------------------------------------------------
DISPLAY = {"policy_number": "POL", "claim_number": "CLM", "invoice_number": "INV", "payout_number": "PAY"}


def walk(x: Any, path: str, out: list) -> None:
    if isinstance(x, dict):
        for k, v in x.items():
            p = f"{path}.{k}"
            if k == "data":  # free-form audit payload
                continue
            if k.endswith("_cents"):
                out.append(f"{p}: legacy '_cents' field; money is whole rupees in '*_inr' (CLAUDE.md)")
            elif k.endswith("_inr") and v is not None and not _isint(v):
                _bad(out, p, "integer rupees (no paise/floats/strings)", v)
            if k == "currency" and v != "INR":
                _bad(out, p, "'INR'", v)
            if (k == "id" or k.endswith("_id")) and k != "request_id" and v is not None and not (isinstance(v, str) and UUID_RE.match(v)):
                _bad(out, p, "UUIDv4 string", v)
            if k.endswith("_at") and v is not None and not (isinstance(v, str) and DT_RE.match(v)):
                _bad(out, p, "ISO-8601 UTC datetime with ms and Z", v)
            if k.endswith("_date") and v is not None and not (isinstance(v, str) and DATE_RE.match(v)):
                _bad(out, p, "date YYYY-MM-DD", v)
            if k in DISPLAY and isinstance(v, str) and isinstance(x.get("id"), str):
                want = f"{DISPLAY[k]}-{x['id'][:8].upper()}"
                if v != want:
                    _bad(out, p, f"{want!r} (prefix + first 8 hex of id, uppercase)", v)
            walk(v, p, out)
    elif isinstance(x, list):
        for i, v in enumerate(x):
            walk(v, f"{path}[{i}]", out)


# ----------------------------------------------------------------------------------------------------------
# Reference implementation of 04 §1 (used by --self-test to prove the VECTORS below match the formula)
# ----------------------------------------------------------------------------------------------------------
def ref_score(product: str, age: int, prior: int, attrs: dict) -> tuple[int, list[tuple[str, int]]]:
    f = [("BASE", 20), ("AGE", 15 if age <= 24 else 5 if age <= 34 else 0 if age <= 54 else 8 if age <= 64 else 15),
         ("PRIOR_CLAIMS", 6 * min(prior, 5))]
    if product == "AUTO":
        v, m = attrs["vehicle_age_years"], attrs["annual_mileage"]
        f += [("VEHICLE_AGE", 0 if v <= 2 else 3 if v <= 9 else 8), ("ANNUAL_MILEAGE", 0 if m <= 10000 else 5 if m <= 20000 else 10)]
    elif product == "HEALTH":
        b = attrs["bmi"]
        f += [("SMOKER", 20 if attrs["smoker"] else 0), ("BMI", 5 if b < 18.5 else 0 if b < 25 else 5 if b < 30 else 10 if b < 35 else 15)]
    else:
        a = attrs["property_age_years"]
        f += [("PROPERTY_AGE", 0 if a <= 10 else 5 if a <= 30 else 10), ("FLOOD_ZONE", 15 if attrs["flood_zone"] else 0)]
    return min(100, sum(p for _, p in f)), f


def ref_tier(score: int) -> tuple[str, int | None]:
    return ("LOW", 10000) if score < 40 else ("MEDIUM", 12500) if score < 60 else ("HIGH", 16000) if score < 80 else ("VERY_HIGH", None)


BASE_BPS = {"AUTO": 120, "HEALTH": 180, "HOME": 35}


def ref_premium(product: str, coverage: int, deductible: int, score: int) -> tuple[int, dict] | None:
    _, tier_bps = ref_tier(score)
    if tier_bps is None:
        return None
    ratio = deductible * 10000 // coverage
    ded_bps = 11000 if ratio < 100 else 10000 if ratio < 500 else 9000
    num = BASE_BPS[product] * coverage * tier_bps * ded_bps
    den = 10 ** 12
    return (2 * num + den) // (2 * den), {"base_rate_bps": BASE_BPS[product], "tier_multiplier_bps": tier_bps, "deductible_factor_bps": ded_bps}


# ---- canonical payloads / vectors (04 §1.5) -------------------------------------------------------------------
def qin(product, age, prior, cov, ded, attrs):
    return {"product_type": product, "applicant_age": age, "prior_claims_count": prior, "coverage_amount_inr": cov,
            "deductible_inr": ded, "risk_attributes": attrs}


AUTO_Q = qin("AUTO", 30, 0, 500_000, 10_000, {"vehicle_age_years": 5, "annual_mileage": 12000})
HEALTH_Q = qin("HEALTH", 40, 1, 1_000_000, 50_000, {"smoker": True, "bmi": 31.0})
HOME_Q = qin("HOME", 45, 2, 3_000_000, 30_000, {"property_age_years": 40, "flood_zone": True})
DECLINE_Q = qin("HEALTH", 66, 5, 1_000_000, 20_000, {"smoker": True, "bmi": 36.0})
ROUND_Q = qin("HOME", 30, 0, 1_001_000, 20_000, {"property_age_years": 5, "flood_zone": False})
# (name, payload, score, tier, premium_or_None)
VECTORS = [("v1_auto_low", AUTO_Q, 33, "LOW", 6_000), ("v2_health_medium", HEALTH_Q, 56, "MEDIUM", 20_250),
           ("v3_home_medium", HOME_Q, 57, "MEDIUM", 13_125), ("v4_health_declined", DECLINE_Q, 100, "VERY_HIGH", None),
           ("v5_home_round_half_up", ROUND_Q, 25, "LOW", 3_504)]
PRODUCT_FACTOR_CODES = {"AUTO": ["VEHICLE_AGE", "ANNUAL_MILEAGE"], "HEALTH": ["SMOKER", "BMI"], "HOME": ["PROPERTY_AGE", "FLOOD_ZONE"]}


# ----------------------------------------------------------------------------------------------------------
# Check framework
# ----------------------------------------------------------------------------------------------------------
class CheckFailure(Exception):
    pass


class Diffs(list):
    def eq(self, path: str, expected: Any, got: Any) -> None:
        if expected != got or type(expected) is not type(got) and not (_isint(expected) and _isint(got)):
            self.append(f"{path}: expected {_short(expected)}, got {_short(got)}")

    def true(self, path: str, cond: bool, expectation: str, got: Any = None) -> None:
        if not cond:
            self.append(f"{path}: expected {expectation}" + ("" if got is None else f", got {_short(got)}"))


@dataclass
class Check:
    id: str
    fn: Callable
    service: str
    needs: tuple
    deps: tuple
    ref: str
    title: str


REG: list[Check] = []
_PREV: dict[str, str] = {}


def check(cid: str, *, service: str, ref: str, title: str, needs: tuple = ALL, deps: tuple = ()):
    def deco(fn):
        REG.append(Check(cid, fn, service, tuple(needs), tuple(deps), ref, title))
        return fn
    return deco


def step(journey: str, n: int, name: str, *, service: str, ref: str, title: str, after: str | None = None):
    cid = f"journey.{journey}.{n:02d}_{name}"
    deps = tuple(x for x in (_PREV.get(journey), after) if x)
    _PREV[journey] = cid
    return check(cid, service=service, ref=ref, title=title, needs=ALL, deps=deps)


def utc_today() -> date:
    return datetime.now(timezone.utc).date()


def parse_dt(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_dec(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def jwt_parts(token: str) -> tuple[dict, dict]:
    h, p, _ = token.split(".")
    return json.loads(b64u_dec(h)), json.loads(b64u_dec(p))


def forge_jwt(claims: dict, alg: str = "HS256", secret: str | None = JWT_SECRET) -> str:
    head = b64u(json.dumps({"alg": alg, "typ": "JWT"}).encode())
    body = b64u(json.dumps(claims).encode())
    sig = b"" if alg == "none" else hmac.new((secret or "").encode(), f"{head}.{body}".encode(), hashlib.sha256).digest()
    return f"{head}.{body}.{b64u(sig)}"


class Ctx:
    def __init__(self, http: httpx.Client, host: str = HOST):
        self.http, self.host = http, host
        self.tokens: dict[str, str] = {}
        self.state: dict[str, Any] = {}
        self.run_id = uuid.uuid4().hex[:8]

    # -- transport -------------------------------------------------------------------------------------------
    def base(self, svc: str) -> str:
        return f"http://{self.host}:{PORTS[svc]}"

    def _send(self, method, url, headers, json_body=None, params=None, content=None):
        h = {"X-Request-Id": str(uuid.uuid4()), **headers}
        try:
            return self.http.request(method, url, headers=h, json=json_body, params=params, content=content)
        except httpx.HTTPError as e:
            raise CheckFailure(f"{method} {url}\n    transport error: {type(e).__name__}: {e}") from e

    def gw(self, method, path, who=None, token=None, json=None, params=None, headers=None, content=None):
        h = dict(headers or {})
        tok = token or (self.token(who) if who else None)
        if tok:
            h["Authorization"] = f"Bearer {tok}"
        return self._send(method, f"{self.base('gateway')}/api/v1{path}", h, json, params, content)

    def direct(self, svc, method, path, key: str | None = INTERNAL_KEY, user: str | None = None, role: str = "CLIENT",
               json=None, params=None, headers=None):
        h = dict(headers or {})
        if key is not None:
            h["X-Internal-Key"] = key
        if user:
            h["X-User-Id"], h["X-User-Role"] = user, role
        return self._send(method, f"{self.base(svc)}{path}", h, json, params)

    def token(self, who: str) -> str:
        if who not in self.tokens:
            u = USERS[who]
            r = self._send("POST", f"{self.base('gateway')}/api/v1/auth/login", {}, {"email": u["email"], "password": u["password"]})
            self.tokens[who] = self.expect(r, 200, AUTH_TOKEN)["access_token"]
        return self.tokens[who]

    def uid(self, who: str) -> str:
        return USERS[who]["id"]

    # -- assertions ------------------------------------------------------------------------------------------
    def _format(self, resp: httpx.Response, diffs: list[str]) -> str:
        req = resp.request
        body = req.content.decode("utf-8", "replace") if req.content else ""
        body = re.sub(r'("password"\s*:\s*)"[^"]*"', r'\1"***"', body)
        try:
            rb = json.dumps(resp.json(), ensure_ascii=False)
        except ValueError:
            rb = resp.text
        short = lambda s, n: s if len(s) <= n else s[:n] + f"...(+{len(s) - n} chars)"
        lines = [f"request : {req.method} {req.url}" + (f"  body={short(body, 300)}" if body else ""),
                 f"response: HTTP {resp.status_code}  {short(rb, 500)}", "diff:"]
        lines += [f"  - {d}" for d in diffs]
        return "\n    ".join(lines)

    def fail(self, resp: httpx.Response, diffs: list[str]):
        raise CheckFailure(self._format(resp, diffs))

    def expect(self, resp: httpx.Response, status: int, schema=None, error: str | None = None):
        """Assert status + body shape (+ error code) and the cross-cutting rules. Returns the parsed body."""
        diffs: list[str] = []
        if resp.status_code != status:
            diffs.append(f"HTTP status: expected {status}, got {resp.status_code}")
        body: Any = None
        if resp.content:
            try:
                body = resp.json()
            except ValueError:
                diffs.append("body: expected JSON, got non-JSON payload")
        sent, got = resp.request.headers.get("x-request-id"), resp.headers.get("x-request-id")
        if sent and got != sent:
            diffs.append(f"X-Request-Id header: expected echo of {sent}, got {got!r}")
        if error is not None:
            ERROR(body, "$", diffs)
            if isinstance(body, dict) and isinstance(body.get("error"), dict):
                e = body["error"]
                if error != "*" and e.get("code") != error:
                    diffs.append(f"$.error.code: expected {error!r}, got {_short(e.get('code'))}")
                if error == "VALIDATION_ERROR" and not e.get("details"):
                    diffs.append("$.error.details: expected non-empty [{field, issue}] on VALIDATION_ERROR")
                if error not in ("VALIDATION_ERROR", "*") and "details" in e:
                    diffs.append("$.error.details: only allowed on VALIDATION_ERROR")
        elif schema is not None and resp.status_code == status:
            schema(body, "$", diffs)
        if body is not None:
            walk(body, "$", diffs)
        if diffs:
            self.fail(resp, diffs)
        return body


def eventually(fn: Callable, timeout: float = 6.0, interval: float = 0.3):
    """Events/notifications are best-effort async (01 §5): poll briefly instead of asserting instantly."""
    end = time.time() + timeout
    while True:
        try:
            return fn()
        except CheckFailure as e:
            last = e
        if time.time() >= end:
            raise last
        time.sleep(interval)


# ---- journey/fixture helpers -----------------------------------------------------------------------------------
def mk_quote(c: Ctx, who: str, payload: dict) -> dict:
    return c.expect(c.gw("POST", "/quotes", who, json=payload), 201, QUOTE)


def mk_policy(c: Ctx, who: str, payload: dict = AUTO_Q) -> dict:
    q = mk_quote(c, who, payload)
    return c.expect(c.gw("POST", "/policies", who, json={"quote_id": q["id"]}), 201, POLICY)


def pay_invoice(c: Ctx, who: str, invoice_id: str, token: str = "tok_visa") -> dict:
    return c.expect(c.gw("POST", f"/billing/invoices/{invoice_id}/pay", who,
                         json={"payment_method": {"type": "CARD", "token": token}}), 200, PAY_RESPONSE)


def mk_active_policy(c: Ctx, who: str = "alice", payload: dict = AUTO_Q) -> dict:
    p = mk_policy(c, who, payload)
    pay_invoice(c, who, p["invoice_id"])
    return c.expect(c.gw("GET", f"/policies/{p['id']}", who), 200, POLICY)


def claim_body(policy: dict, amount: int = 150_000, **kw) -> dict:
    b = {"policy_id": policy["id"], "claim_type": "ACCIDENT", "incident_date": policy["start_date"],
         "description": "Rear-ended at a junction; bumper and boot damaged.", "claimed_amount_inr": amount}
    b.update(kw)
    return b


def mk_claim(c: Ctx, who: str, policy: dict, amount: int = 150_000) -> dict:
    return c.expect(c.gw("POST", "/claims", who, json=claim_body(policy, amount)), 201, CLAIM)


def probe_body(c: Ctx, **over) -> dict:
    ev = {"event_type": "HARNESS_PROBE", "actor_user_id": c.uid("admin"), "actor_role": "ADMIN", "entity_type": "POLICY",
          "entity_id": str(uuid.uuid4()), "summary": f"verify_local probe {c.run_id}", "data": {"run": c.run_id}}
    ev.update(over)
    return ev


def probe_event(c: Ctx, **over) -> tuple[httpx.Response, dict]:
    ev = probe_body(c, **over)
    return c.direct("notify", "POST", "/internal/events", json=ev), ev


# ==========================================================================================================
# 1. HEALTH
# ==========================================================================================================
def _reg_health(svc: str) -> None:
    @check(f"health.{svc}", service=svc, ref="02 §0.1 Health; 01 §2", title=f"{svc} GET /health on :{PORTS[svc]}", needs=())
    def _(c: Ctx):
        if svc in c.state.get("unreachable", ()):  # already probed; don't wait for another connect timeout
            raise CheckFailure(f"GET {c.base(svc)}/health\n    transport error: nothing answered within 2 s (connection refused/timeout) - {svc} is not running")
        c.expect(c.direct(svc, "GET", "/health", key=None), 200, health(svc))


for _svc in ALL:
    _reg_health(_svc)

# ==========================================================================================================
# 2. CONTRACT - security (CLAUDE.md "Security & RBAC"; 01 §3; 02 §1)
# ==========================================================================================================
_PROBE = {"policy": "/policies", "claims": "/claims", "underwriting": "/underwriting/assessments",
          "billing": "/billing/invoices", "notify": "/notifications"}


def _reg_internal_key(svc: str, path: str) -> None:
    @check(f"contract.security.internal_key.{svc}", service=svc, ref="CLAUDE.md Security & RBAC; 02 §0.2 UNAUTHENTICATED",
           title=f"{svc} rejects calls without/with wrong X-Internal-Key", needs=(svc,))
    def _(c: Ctx):
        for key in (None, "definitely-wrong-key"):
            c.expect(c.direct(svc, "GET", path, key=key, user=c.uid("admin"), role="ADMIN"), 401, error="UNAUTHENTICATED")
        sch = notif_page(T_ANY) if svc == "notify" else page(T_ANY)
        c.expect(c.direct(svc, "GET", path, user=c.uid("admin"), role="ADMIN"), 200, sch)


for _svc, _path in _PROBE.items():
    _reg_internal_key(_svc, _path)


@check("contract.security.gateway_blocks_internal", service="gateway", ref="02 §1 pipeline; 01 §3", title="gateway 404s any /internal path (before auth)", needs=("gateway",))
def _(c: Ctx):
    for path in ("/internal/events", "/policies/internal/x", "/internal/policies/x/coverage"):
        c.expect(c.gw("POST", path, json={}), 404, error="NOT_FOUND")
        c.expect(c.gw("GET", path, "admin"), 404, error="NOT_FOUND")


@check("contract.security.gateway_header_spoofing", service="gateway", ref="02 §1 pipeline (strip X-User-*)", title="client-supplied X-User-Role/X-User-Id are ignored", needs=ALL)
def _(c: Ctx):
    spoof = {"X-User-Id": c.uid("admin"), "X-User-Role": "ADMIN", "X-Internal-Key": INTERNAL_KEY}
    c.expect(c.gw("GET", "/policies/stats", "alice", headers=spoof), 403, error="FORBIDDEN")
    me = c.expect(c.gw("GET", "/auth/me", "alice", headers=spoof), 200, USER)
    d = Diffs()
    d.eq("$.id", c.uid("alice"), me["id"])
    d.eq("$.role", "CLIENT", me["role"])
    if d:
        c.fail(c.gw("GET", "/auth/me", "alice", headers=spoof), d)


@check("contract.security.gateway_jwt", service="gateway", ref="02 §1 JWT; 02 §0.2 UNAUTHENTICATED", title="missing / malformed / tampered / alg=none / expired JWT -> 401", needs=("gateway",))
def _(c: Ctx):
    good = c.token("alice")
    h, p = jwt_parts(good)
    tampered = f"{b64u(json.dumps(h).encode())}.{b64u(json.dumps({**p, 'role': 'ADMIN'}).encode())}.{good.split('.')[2]}"
    now = int(time.time())
    base = {"sub": c.uid("alice"), "role": "CLIENT", "email": USERS["alice"]["email"]}
    cases = {"missing": None, "garbage": "abc.def.ghi", "tampered_payload": tampered,
             "alg_none": forge_jwt({**base, "iat": now, "exp": now + 3600}, alg="none"),
             "expired": forge_jwt({**base, "iat": now - 7200, "exp": now - 3600})}
    for label, tok in cases.items():
        r = c.gw("GET", "/auth/me", token=tok)
        try:
            c.expect(r, 401, error="UNAUTHENTICATED")
        except CheckFailure as e:
            raise CheckFailure(f"case '{label}':\n    {e}") from None


@check("contract.security.gateway_cors", service="gateway", ref="01 §3 CORS", title="CORS allows only http://localhost:5173", needs=("gateway",))
def _(c: Ctx):
    url = f"{c.base('gateway')}/api/v1/auth/login"
    pre = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type"}
    ok = c._send("OPTIONS", url, {"Origin": "http://localhost:5173", **pre})
    d = Diffs()
    d.true("preflight HTTP status", ok.status_code in (200, 204), "200 or 204", ok.status_code)
    d.eq("Access-Control-Allow-Origin (localhost:5173)", "http://localhost:5173", ok.headers.get("access-control-allow-origin"))
    if d:
        c.fail(ok, d)
    evil = c._send("OPTIONS", url, {"Origin": "http://evil.example", **pre})
    allow = evil.headers.get("access-control-allow-origin")
    if allow in ("*", "http://evil.example"):
        c.fail(evil, [f"Access-Control-Allow-Origin: expected absent for foreign origin, got {allow!r}"])


@check("contract.security.gateway_unknown_route", service="gateway", ref="02 §1 (unknown path -> 404)", title="unknown route -> 404 NOT_FOUND uniform error", needs=("gateway",))
def _(c: Ctx):
    c.expect(c.gw("GET", "/definitely-not-a-route", "alice"), 404, error="NOT_FOUND")


# ==========================================================================================================
# 3. CONTRACT - gateway (02 §1)
# ==========================================================================================================
@check("contract.gateway.login", service="gateway", ref="02 §1 login; JWT claims", title="login -> AuthToken + HS256 JWT {sub,role,email,iat,exp}, 3600 s", needs=("gateway",))
def _(c: Ctx):
    for who in ("alice", "admin"):
        u = USERS[who]
        r = c._send("POST", f"{c.base('gateway')}/api/v1/auth/login", {}, {"email": u["email"], "password": u["password"]})
        body = c.expect(r, 200, AUTH_TOKEN)
        head, claims = jwt_parts(body["access_token"])
        d = Diffs()
        d.eq("jwt.header.alg", "HS256", head.get("alg"))
        d.eq("jwt.claims keys", ["email", "exp", "iat", "role", "sub"], sorted(claims))
        d.eq("jwt.claims.sub", u["id"], claims.get("sub"))
        d.eq("jwt.claims.role", u["role"], claims.get("role"))
        d.eq("jwt.claims.email", u["email"], claims.get("email"))
        if _isint(claims.get("exp")) and _isint(claims.get("iat")):
            d.eq("jwt exp - iat", 3600, claims["exp"] - claims["iat"])
        d.eq("$.user.id", u["id"], body["user"]["id"])
        d.eq("$.user.role", u["role"], body["user"]["role"])
        d.true("response body", "password" not in json.dumps(body).lower(), "no password data")
        if d:
            c.fail(r, d)


@check("contract.gateway.login_failures", service="gateway", ref="02 §1 login errors", title="bad credentials -> 401 INVALID_CREDENTIALS (same message); bad body -> 422; bad JSON -> 400", needs=("gateway",))
def _(c: Ctx):
    url = f"{c.base('gateway')}/api/v1/auth/login"
    r1 = c._send("POST", url, {}, {"email": "nobody@example.com", "password": "Whatever@1"})
    r2 = c._send("POST", url, {}, {"email": USERS["alice"]["email"], "password": "wrong-password"})
    b1, b2 = c.expect(r1, 401, error="INVALID_CREDENTIALS"), c.expect(r2, 401, error="INVALID_CREDENTIALS")
    if b1["error"]["message"] != b2["error"]["message"]:
        c.fail(r2, [f"$.error.message: unknown-email and wrong-password must be identical; got {_short(b1['error']['message'])} vs {_short(b2['error']['message'])}"])
    for label, body in {"missing_password": {"email": "alice@example.com"}, "bad_email": {"email": "not-an-email", "password": "x"},
                        "extra_field": {"email": "alice@example.com", "password": "Client@123", "admin": True}}.items():
        try:
            c.expect(c._send("POST", url, {}, body), 422, error="VALIDATION_ERROR")
        except CheckFailure as e:
            raise CheckFailure(f"case '{label}':\n    {e}") from None
    c.expect(c._send("POST", url, {"Content-Type": "application/json"}, content='{"email": '), 400, error="BAD_REQUEST")


@check("contract.gateway.me", service="gateway", ref="02 §1 GET /auth/me", title="GET /auth/me returns the authenticated User", needs=("gateway",))
def _(c: Ctx):
    for who in ("alice", "admin"):
        body = c.expect(c.gw("GET", "/auth/me", who), 200, USER)
        d = Diffs()
        d.eq("$.id", USERS[who]["id"], body["id"])
        d.eq("$.email", USERS[who]["email"], body["email"])
        d.eq("$.role", USERS[who]["role"], body["role"])
        if d:
            c.fail(c.gw("GET", "/auth/me", who), d)


@check("contract.gateway.system_health", service="gateway", ref="02 §1 SystemHealth; 04 §5", title="/system/health aggregates all six services (ADMIN only)", needs=ALL)
def _(c: Ctx):
    r = c.gw("GET", "/system/health", "admin")
    body = c.expect(r, 200, SYSTEM_HEALTH)
    d = Diffs()
    d.eq("$.status", "UP", body["status"])
    d.eq("service names", sorted(ALL), sorted(s["name"] for s in body["services"]))
    for s in body["services"]:
        d.eq(f"service {s['name']} port", PORTS.get(s["name"]), s["port"])
        d.eq(f"service {s['name']} status", "UP", s["status"])
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", "/system/health", "alice"), 403, error="FORBIDDEN")


# ==========================================================================================================
# 4. CONTRACT - underwriting (02 §3, 04 §1)
# ==========================================================================================================
def _assess(c: Ctx, payload: dict, **kw):
    return c.direct("underwriting", "POST", "/internal/assessments", json={**payload, "requested_by_user_id": c.uid("alice")}, **kw)


@check("contract.underwriting.vectors", service="underwriting", ref="04 §1.2-1.5 test vectors; 02 §3 Assessment", title="5 test vectors: score, tier, decision, INR premium, factor order, breakdown", needs=("underwriting",))
def _(c: Ctx):
    for name, payload, score, tier, premium in VECTORS:
        r = _assess(c, payload)
        b = c.expect(r, 201, ASSESSMENT)
        d = Diffs()
        d.eq("$.risk_score", score, b["risk_score"])
        d.eq("$.risk_tier", tier, b["risk_tier"])
        d.eq("$.decision", "DECLINED" if premium is None else "APPROVED", b["decision"])
        d.eq("$.annual_premium_inr", premium, b["annual_premium_inr"])
        d.eq("$.input (echo)", payload, b["input"])
        d.eq("$.requested_by_user_id", c.uid("alice"), b["requested_by_user_id"])
        codes = [f["code"] for f in b["factors"]]
        d.eq("$.factors[].code order", ["BASE", "AGE", "PRIOR_CLAIMS"] + PRODUCT_FACTOR_CODES[payload["product_type"]], codes)
        d.eq("sum($.factors[].points)", score, sum(f["points"] for f in b["factors"]))
        if premium is None:
            d.eq("$.premium_breakdown", None, b["premium_breakdown"])
        else:
            d.eq("$.premium_breakdown", ref_premium(payload["product_type"], payload["coverage_amount_inr"], payload["deductible_inr"], score)[1], b["premium_breakdown"])
        if d:
            raise CheckFailure(f"vector {name}:\n    " + c._format(r, d))


@check("contract.underwriting.validation", service="underwriting", ref="04 §1.1 validation; 02 §0.2 VALIDATION_ERROR", title="invalid inputs -> 422 VALIDATION_ERROR with details", needs=("underwriting",))
def _(c: Ctx):
    def mut(**over):
        return {**AUTO_Q, **over}
    cases = {
        "age_17": mut(applicant_age=17), "age_100": mut(applicant_age=100), "prior_claims_11": mut(prior_claims_count=11),
        "unknown_product": mut(product_type="BOAT"), "coverage_below_min": mut(coverage_amount_inr=99_999),
        "coverage_above_max": mut(coverage_amount_inr=5_000_001), "deductible_over_20pct": mut(deductible_inr=100_001),
        "deductible_negative": mut(deductible_inr=-1), "coverage_float": mut(coverage_amount_inr=500_000.5),
        "attrs_extra_key": mut(risk_attributes={**AUTO_Q["risk_attributes"], "color": "red"}),
        "attrs_missing_key": mut(risk_attributes={"vehicle_age_years": 5}),
        "attrs_wrong_product": mut(risk_attributes={"smoker": False, "bmi": 22.0}),
        "attrs_vehicle_age_31": mut(risk_attributes={"vehicle_age_years": 31, "annual_mileage": 1000}),
        "extra_top_level": {**AUTO_Q, "premium_override": 1},
    }
    for label, body in cases.items():
        r = c.direct("underwriting", "POST", "/internal/assessments", json={**body, "requested_by_user_id": c.uid("alice")})
        try:
            c.expect(r, 422, error="VALIDATION_ERROR")
        except CheckFailure as e:
            raise CheckFailure(f"case '{label}':\n    {e}") from None
    c.expect(c.direct("underwriting", "POST", "/internal/assessments", json=AUTO_Q), 422, error="VALIDATION_ERROR")  # requested_by_user_id missing
    h_bad = {**HEALTH_Q, "risk_attributes": {"smoker": False, "bmi": 9.9}}
    c.expect(_assess(c, h_bad), 422, error="VALIDATION_ERROR")


@check("contract.underwriting.admin_read", service="underwriting", ref="02 §3 GET /underwriting/assessments[/{id}]; 04 §5", title="admin list/get, filters, pagination limits, CLIENT 403, unknown 404", needs=ALL)
def _(c: Ctx):
    made = c.expect(_assess(c, DECLINE_Q), 201, ASSESSMENT)
    lst = c.expect(c.gw("GET", "/underwriting/assessments", "admin", params={"page_size": 100}), 200, page(ASSESSMENT))
    d = Diffs()
    d.true("$.items contains the newest assessment (newest first)", any(i["id"] == made["id"] for i in lst["items"]), f"id {made['id']} in first page")
    if d:
        c.fail(c.gw("GET", "/underwriting/assessments", "admin", params={"page_size": 100}), d)
    flt = c.expect(c.gw("GET", "/underwriting/assessments", "admin", params={"decision": "DECLINED", "page_size": 100}), 200, page(ASSESSMENT))
    bad = [i["id"] for i in flt["items"] if i["decision"] != "DECLINED"]
    if bad:
        c.fail(c.gw("GET", "/underwriting/assessments", "admin", params={"decision": "DECLINED"}), [f"filter decision=DECLINED returned non-declined ids {bad}"])
    one = c.expect(c.gw("GET", f"/underwriting/assessments/{made['id']}", "admin"), 200, ASSESSMENT)
    d = Diffs()
    d.eq("$.id", made["id"], one["id"])
    d.eq("$.risk_score", 100, one["risk_score"])
    if d:
        c.fail(c.gw("GET", f"/underwriting/assessments/{made['id']}", "admin"), d)
    c.expect(c.gw("GET", "/underwriting/assessments", "alice"), 403, error="FORBIDDEN")
    c.expect(c.gw("GET", f"/underwriting/assessments/{made['id']}", "alice"), 403, error="FORBIDDEN")
    c.expect(c.gw("GET", f"/underwriting/assessments/{uuid.uuid4()}", "admin"), 404, error="NOT_FOUND")
    c.expect(c.gw("GET", "/underwriting/assessments", "admin", params={"page_size": 101}), 422, error="VALIDATION_ERROR")


# ==========================================================================================================
# 5. CONTRACT - policy (02 §2)
# ==========================================================================================================
@check("contract.policy.quote_rbac_validation", service="policy", ref="02 §2 POST /quotes; 04 §5", title="quote: 401 no token, 403 ADMIN, 422 invalid/extra fields", needs=ALL)
def _(c: Ctx):
    c.expect(c.gw("POST", "/quotes", json=AUTO_Q), 401, error="UNAUTHENTICATED")
    c.expect(c.gw("POST", "/quotes", "admin", json=AUTO_Q), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", "/quotes", "alice", json={**AUTO_Q, "applicant_age": 17}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", "/quotes", "alice", json={**AUTO_Q, "annual_premium_inr": 1}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", "/quotes", "alice", json={**AUTO_Q, "risk_attributes": {"smoker": True, "bmi": 20.0}}), 422, error="VALIDATION_ERROR")


@check("contract.policy.quote_declined", service="policy", ref="02 §2 Quote; 04 §1.3", title="VERY_HIGH risk -> 201 DECLINED quote, premium null; buying it -> 422 QUOTE_DECLINED", needs=ALL)
def _(c: Ctx):
    q = mk_quote(c, "alice", DECLINE_Q)
    d = Diffs()
    d.eq("$.status", "DECLINED", q["status"])
    d.eq("$.decision", "DECLINED", q["decision"])
    d.eq("$.risk_score", 100, q["risk_score"])
    d.eq("$.annual_premium_inr", None, q["annual_premium_inr"])
    if d:
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), d)
    c.expect(c.gw("POST", "/policies", "alice", json={"quote_id": q["id"]}), 422, error="QUOTE_DECLINED")


@check("contract.policy.purchase_rules", service="policy", ref="02 §2 POST /policies, quotes/policies reads; 04 §2", title="buy: 404 non-owner, 201 PENDING_PAYMENT, quote CONVERTED, 409 QUOTE_ALREADY_USED, ownership 404s", needs=ALL)
def _(c: Ctx):
    q = mk_quote(c, "alice", AUTO_Q)
    d = Diffs()
    d.eq("$.status", "QUOTED", q["status"])
    d.eq("$.risk_score", 33, q["risk_score"])
    d.eq("$.annual_premium_inr", 6_000, q["annual_premium_inr"])
    d.eq("$.owner_user_id", c.uid("alice"), q["owner_user_id"])
    d.eq("expires_at - created_at (s)", 86_400, int((parse_dt(q["expires_at"]) - parse_dt(q["created_at"])).total_seconds()))
    if d:
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), d)
    c.expect(c.gw("GET", f"/quotes/{q['id']}", "bob"), 404, error="NOT_FOUND")
    c.expect(c.gw("GET", f"/quotes/{q['id']}", "admin"), 200, QUOTE)
    c.expect(c.gw("POST", "/policies", "bob", json={"quote_id": q["id"]}), 404, error="NOT_FOUND")
    c.expect(c.gw("POST", "/policies", "admin", json={"quote_id": q["id"]}), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", "/policies", "alice", json={"quote_id": str(uuid.uuid4())}), 404, error="NOT_FOUND")
    c.expect(c.gw("POST", "/policies", "alice", json={"quote_id": "nope"}), 422, error="VALIDATION_ERROR")
    pol = c.expect(c.gw("POST", "/policies", "alice", json={"quote_id": q["id"]}), 201, POLICY)
    d = Diffs()
    d.eq("$.status", "PENDING_PAYMENT", pol["status"])
    d.eq("$.start_date", None, pol["start_date"])
    d.eq("$.end_date", None, pol["end_date"])
    d.eq("$.annual_premium_inr", 6_000, pol["annual_premium_inr"])
    d.eq("$.quote_id", q["id"], pol["quote_id"])
    if d:
        c.fail(c.gw("GET", f"/policies/{pol['id']}", "alice"), d)
    d = Diffs()
    d.eq("quote.status after purchase", "CONVERTED", c.expect(c.gw("GET", f"/quotes/{q['id']}", "alice"), 200, QUOTE)["status"])
    if d:
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), d)
    c.expect(c.gw("POST", "/policies", "alice", json={"quote_id": q["id"]}), 409, error="QUOTE_ALREADY_USED")
    c.expect(c.gw("GET", f"/policies/{pol['id']}", "bob"), 404, error="NOT_FOUND")
    c.expect(c.gw("GET", f"/policies/{pol['id']}", "admin"), 200, POLICY)
    c.expect(c.gw("GET", f"/policies/{uuid.uuid4()}", "alice"), 404, error="NOT_FOUND")
    mine = c.expect(c.gw("GET", "/policies", "alice", params={"status": "PENDING_PAYMENT", "page_size": 100}), 200, page(POLICY))
    others = c.expect(c.gw("GET", "/policies", "bob", params={"page_size": 100}), 200, page(POLICY))
    d = Diffs()
    d.true("alice's list contains her policy", any(i["id"] == pol["id"] for i in mine["items"]), "present")
    d.true("alice's list only has her own policies", all(i["owner_user_id"] == c.uid("alice") for i in mine["items"]), "all owner == alice")
    d.true("bob's list excludes alice's policy", all(i["id"] != pol["id"] for i in others["items"]), "absent")
    d.true("bob's list only has his own policies", all(i["owner_user_id"] == c.uid("bob") for i in others["items"]), "all owner == bob")
    if d:
        c.fail(c.gw("GET", "/policies", "bob"), d)


@check("contract.policy.cancel_pending", service="policy", ref="02 §2 cancel; 04 §2; 01 §4 call B(void)", title="cancel PENDING_PAYMENT voids invoice; 409s; ownership 404", needs=ALL)
def _(c: Ctx):
    pol = mk_policy(c, "alice")
    c.expect(c.gw("POST", f"/policies/{pol['id']}/cancel", "bob", json={}), 404, error="NOT_FOUND")
    r = c.gw("POST", f"/policies/{pol['id']}/cancel", "alice", json={"reason": "changed my mind"})
    cancelled = c.expect(r, 200, POLICY)
    d = Diffs()
    d.eq("$.status", "CANCELLED", cancelled["status"])
    d.eq("$.cancel_reason", "changed my mind", cancelled["cancel_reason"])
    d.true("$.cancelled_at set", cancelled["cancelled_at"] is not None, "ISO datetime")
    if d:
        c.fail(r, d)
    inv = c.expect(c.gw("GET", f"/billing/invoices/{pol['invoice_id']}", "alice"), 200, INVOICE)
    if inv["status"] != "VOID":
        c.fail(c.gw("GET", f"/billing/invoices/{pol['invoice_id']}", "alice"), [f"invoice.status after cancel: expected 'VOID', got {inv['status']!r}"])
    c.expect(c.gw("POST", f"/billing/invoices/{pol['invoice_id']}/pay", "alice", json={"payment_method": {"type": "CARD", "token": "tok_visa"}}), 409, error="INVOICE_NOT_PAYABLE")
    c.expect(c.gw("POST", f"/policies/{pol['id']}/cancel", "alice", json={}), 409, error="INVALID_STATE_TRANSITION")
    c.state["cancelled_policy"] = cancelled


@check("contract.policy.stats_rbac", service="policy", ref="02 §2 PolicyStats; 04 §5", title="GET /policies/stats ADMIN only, counts consistent", needs=ALL)
def _(c: Ctx):
    r = c.gw("GET", "/policies/stats", "admin")
    s = c.expect(r, 200, POLICY_STATS)
    d = Diffs()
    d.eq("sum(by_status)", s["total"], sum(s["by_status"].values()))
    d.eq("sum(by_product)", s["total"], sum(s["by_product"].values()))
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", "/policies/stats", "alice"), 403, error="FORBIDDEN")


@check("contract.policy.internal_coverage", service="policy", ref="02 §2 Coverage; 04 §2 coverage check", title="GET /internal/policies/{id}/coverage: PENDING -> covered=false POLICY_NOT_ACTIVE; 404; 422", needs=ALL)
def _(c: Ctx):
    pol = mk_policy(c, "alice")
    today = utc_today().isoformat()
    r = c.direct("policy", "GET", f"/internal/policies/{pol['id']}/coverage", params={"incident_date": today})
    cov = c.expect(r, 200, COVERAGE)
    d = Diffs()
    d.eq("$.covered", False, cov["covered"])
    d.eq("$.reason", "POLICY_NOT_ACTIVE", cov["reason"])
    d.eq("$.owner_user_id", c.uid("alice"), cov["owner_user_id"])
    d.eq("$.coverage_amount_inr", 500_000, cov["coverage_amount_inr"])
    d.eq("$.deductible_inr", 10_000, cov["deductible_inr"])
    if d:
        c.fail(r, d)
    c.expect(c.direct("policy", "GET", f"/internal/policies/{uuid.uuid4()}/coverage", params={"incident_date": today}), 404, error="NOT_FOUND")
    c.expect(c.direct("policy", "GET", f"/internal/policies/{pol['id']}/coverage", params={"incident_date": "2026-13-45"}), 422, error="VALIDATION_ERROR")
    c.expect(c.direct("policy", "GET", f"/internal/policies/{pol['id']}/coverage"), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("GET", f"/internal/policies/{pol['id']}/coverage"), 404, error="NOT_FOUND")


@check("contract.policy.internal_activate_guard", service="policy", ref="02 §2 activate", title="activate: 404 unknown, 422 invoice mismatch (policy untouched), 409 on CANCELLED", needs=ALL)
def _(c: Ctx):
    paid_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    pol = mk_policy(c, "alice")
    c.expect(c.direct("policy", "POST", f"/internal/policies/{uuid.uuid4()}/activate", json={"invoice_id": str(uuid.uuid4()), "paid_at": paid_at}), 404, error="NOT_FOUND")
    c.expect(c.direct("policy", "POST", f"/internal/policies/{pol['id']}/activate", json={"invoice_id": str(uuid.uuid4()), "paid_at": paid_at}), 422, error="*")
    still = c.expect(c.gw("GET", f"/policies/{pol['id']}", "alice"), 200, POLICY)
    if still["status"] != "PENDING_PAYMENT":
        c.fail(c.gw("GET", f"/policies/{pol['id']}", "alice"), [f"policy.status after rejected activation: expected 'PENDING_PAYMENT', got {still['status']!r}"])
    cancelled = c.state.get("cancelled_policy") or mk_policy(c, "alice")
    if cancelled["status"] != "CANCELLED":
        c.expect(c.gw("POST", f"/policies/{cancelled['id']}/cancel", "alice", json={}), 200, POLICY)
    c.expect(c.direct("policy", "POST", f"/internal/policies/{cancelled['id']}/activate", json={"invoice_id": cancelled["invoice_id"], "paid_at": paid_at}), 409, error="INVALID_STATE_TRANSITION")


# ==========================================================================================================
# 6. CONTRACT - billing (02 §5, 04 §4)
# ==========================================================================================================
@check("contract.billing.pay_rules", service="billing", ref="02 §5 pay semantics; 04 §4; 01 §5", title="pay: 403/404/422/402/200/409; invoice PAID+synced; policy ACTIVE with 365-day term", needs=ALL)
def _(c: Ctx):
    pol = mk_policy(c, "alice")
    iid = pol["invoice_id"]
    inv = c.expect(c.gw("GET", f"/billing/invoices/{iid}", "alice"), 200, INVOICE)
    d = Diffs()
    d.eq("invoice.status", "OPEN", inv["status"])
    d.eq("invoice.amount_inr", 6_000, inv["amount_inr"])
    d.eq("invoice.policy_synced", False, inv["policy_synced"])
    d.eq("invoice.due_date", (parse_dt(inv["created_at"]).date() + timedelta(days=14)).isoformat(), inv["due_date"])
    if d:
        c.fail(c.gw("GET", f"/billing/invoices/{iid}", "alice"), d)
    good = {"payment_method": {"type": "CARD", "token": "tok_visa"}}
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "admin", json=good), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "bob", json=good), 404, error="NOT_FOUND")
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "alice", json={"payment_method": {"type": "CARD", "token": "bad token!"}}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "alice", json={"payment_method": {"type": "UPI", "token": "tok_visa"}}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "alice", json={"payment_method": {"type": "CARD", "token": "tok_declined"}}), 402, error="PAYMENT_DECLINED")
    inv = c.expect(c.gw("GET", f"/billing/invoices/{iid}", "alice"), 200, INVOICE)
    pol_now = c.expect(c.gw("GET", f"/policies/{pol['id']}", "alice"), 200, POLICY)
    d = Diffs()
    d.eq("invoice.status after decline", "OPEN", inv["status"])
    d.eq("policy.status after decline", "PENDING_PAYMENT", pol_now["status"])
    if d:
        c.fail(c.gw("GET", f"/billing/invoices/{iid}", "alice"), d)
    r = c.gw("POST", f"/billing/invoices/{iid}/pay", "alice", json=good)
    res = c.expect(r, 200, PAY_RESPONSE)
    d = Diffs()
    d.eq("$.invoice.status", "PAID", res["invoice"]["status"])
    d.eq("$.invoice.policy_synced", True, res["invoice"]["policy_synced"])
    d.true("$.invoice.paid_at set", res["invoice"]["paid_at"] is not None, "ISO datetime")
    d.eq("$.payment.status", "SUCCEEDED", res["payment"]["status"])
    d.eq("$.payment.amount_inr", 6_000, res["payment"]["amount_inr"])
    d.eq("$.payment.invoice_id", iid, res["payment"]["invoice_id"])
    if d:
        c.fail(r, d)
    active = c.expect(c.gw("GET", f"/policies/{pol['id']}", "alice"), 200, POLICY)
    d = Diffs()
    d.eq("policy.status after payment", "ACTIVE", active["status"])
    d.eq("policy.start_date", res["invoice"]["paid_at"][:10], active["start_date"])
    if active["start_date"]:
        d.eq("policy.end_date (start + 364d)", (date.fromisoformat(active["start_date"]) + timedelta(days=364)).isoformat(), active["end_date"])
    if d:
        c.fail(c.gw("GET", f"/policies/{pol['id']}", "alice"), d)
    c.expect(c.gw("POST", f"/billing/invoices/{iid}/pay", "alice", json=good), 409, error="INVOICE_ALREADY_PAID")


@check("contract.billing.admin_views", service="billing", ref="02 §5 ledger/summary/lists; 04 §4-5", title="ledger rows balance per txn, seq desc; summary arithmetic; CLIENT 403; own-only lists", needs=ALL)
def _(c: Ctx):
    mk_active_policy(c, "alice")
    r = c.gw("GET", "/billing/ledger", "admin", params={"page_size": 100})
    led = c.expect(r, 200, page(LEDGER_ENTRY))
    d = Diffs()
    seqs = [e["seq"] for e in led["items"]]
    d.eq("$.items[].seq order", sorted(seqs, reverse=True), seqs)
    by_txn: dict[str, list[dict]] = {}
    for e in led["items"]:
        by_txn.setdefault(e["txn_id"], []).append(e)
    for txn, rows in by_txn.items():
        if len(rows) == 2:  # skip a txn split across the page boundary
            deb = [x for x in rows if x["direction"] == "DEBIT"]
            cre = [x for x in rows if x["direction"] == "CREDIT"]
            d.true(f"txn {txn[:8]} has exactly one DEBIT and one CREDIT", len(deb) == 1 and len(cre) == 1, "1 DEBIT + 1 CREDIT")
            if len(deb) == 1 and len(cre) == 1:
                d.eq(f"txn {txn[:8]} debit/credit amount", deb[0]["amount_inr"], cre[0]["amount_inr"])
        else:
            d.true(f"txn {txn[:8]} row count", len(rows) <= 2, "<= 2 rows", len(rows))
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", "/billing/ledger", "alice"), 403, error="FORBIDDEN")
    r = c.gw("GET", "/billing/summary", "admin")
    s = c.expect(r, 200, BILLING_SUMMARY)
    d = Diffs()
    d.eq("net_position_inr = collected - paid", s["premiums_collected_inr"] - s["claims_paid_inr"], s["net_position_inr"])
    d.true("premiums_collected_inr >= 6000 after a paid policy", s["premiums_collected_inr"] >= 6_000, ">= 6000", s["premiums_collected_inr"])
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", "/billing/summary", "alice"), 403, error="FORBIDDEN")
    mine = c.expect(c.gw("GET", "/billing/invoices", "alice", params={"page_size": 100}), 200, page(INVOICE))
    if any(i["owner_user_id"] != c.uid("alice") for i in mine["items"]):
        c.fail(c.gw("GET", "/billing/invoices", "alice"), ["CLIENT invoice list leaked another user's invoices"])
    c.expect(c.gw("GET", "/billing/invoices", "admin"), 200, page(INVOICE))
    c.expect(c.gw("GET", "/billing/payouts", "alice"), 200, page(PAYOUT))
    c.expect(c.gw("GET", "/billing/payouts", "admin"), 200, page(PAYOUT))


@check("contract.billing.internal_rules", service="billing", ref="02 §5 internal endpoints", title="invoice idempotent on policy_id; amount<1 -> 422; void 404/200; payout validation", needs=ALL)
def _(c: Ctx):
    pol = mk_policy(c, "alice")
    r = c.direct("billing", "POST", "/internal/invoices", json={"policy_id": pol["id"], "owner_user_id": c.uid("alice"), "amount_inr": 6_000})
    inv = c.expect(r, 200, INVOICE)
    if inv["id"] != pol["invoice_id"]:
        c.fail(r, [f"idempotency on policy_id: expected existing invoice {pol['invoice_id']}, got new {inv['id']}"])
    c.expect(c.direct("billing", "POST", "/internal/invoices", json={"policy_id": str(uuid.uuid4()), "owner_user_id": c.uid("alice"), "amount_inr": 0}), 422, error="VALIDATION_ERROR")
    c.expect(c.direct("billing", "POST", "/internal/invoices", json={"policy_id": str(uuid.uuid4()), "owner_user_id": c.uid("alice"), "amount_inr": 100.5}), 422, error="VALIDATION_ERROR")
    c.expect(c.direct("billing", "POST", "/internal/payouts", json={"claim_id": str(uuid.uuid4()), "policy_id": pol["id"], "owner_user_id": c.uid("alice"), "amount_inr": 0}), 422, error="VALIDATION_ERROR")
    c.expect(c.direct("billing", "POST", "/internal/invoices/void", json={"policy_id": str(uuid.uuid4())}), 404, error="NOT_FOUND")
    voided = c.expect(c.direct("billing", "POST", "/internal/invoices/void", json={"policy_id": pol["id"]}), 200, INVOICE)
    d = Diffs()
    d.eq("$.status", "VOID", voided["status"])
    if d:
        c.fail(c.direct("billing", "POST", "/internal/invoices/void", json={"policy_id": pol["id"]}), d)
    c.expect(c.direct("billing", "POST", "/internal/invoices/void", json={"policy_id": pol["id"]}), 200, INVOICE)  # already VOID -> 200
    paid_pol = mk_active_policy(c, "alice")
    c.expect(c.direct("billing", "POST", "/internal/invoices/void", json={"policy_id": paid_pol["id"]}), 409, error="INVOICE_ALREADY_PAID")


# ==========================================================================================================
# 7. CONTRACT - claims (02 §4, 04 §3)
# ==========================================================================================================
@check("contract.claims.submit_rules", service="claims", ref="02 §4 POST /claims; 04 §2 coverage", title="submit: 403 ADMIN, 422 validation, 404 non-owner, POLICY_NOT_ACTIVE, OUTSIDE_COVERAGE_PERIOD, EXCEEDS_COVERAGE, 201", needs=ALL)
def _(c: Ctx):
    pol = mk_active_policy(c, "alice")
    c.expect(c.gw("POST", "/claims", "admin", json=claim_body(pol)), 403, error="FORBIDDEN")
    tomorrow = (utc_today() + timedelta(days=1)).isoformat()
    bad = {"future_date": {"incident_date": tomorrow}, "short_description": {"description": "short"}, "zero_amount": {"claimed_amount_inr": 0},
           "float_amount": {"claimed_amount_inr": 1500.5}, "bad_claim_type": {"claim_type": "ALIENS"}, "extra_field": {"approved_amount_inr": 1}}
    for label, over in bad.items():
        try:
            c.expect(c.gw("POST", "/claims", "alice", json=claim_body(pol, **over)), 422, error="VALIDATION_ERROR")
        except CheckFailure as e:
            raise CheckFailure(f"case '{label}':\n    {e}") from None
    c.expect(c.gw("POST", "/claims", "bob", json=claim_body(pol)), 404, error="NOT_FOUND")
    c.expect(c.gw("POST", "/claims", "alice", json=claim_body(pol, policy_id=str(uuid.uuid4()))), 404, error="NOT_FOUND")
    pending = mk_policy(c, "alice")
    c.expect(c.gw("POST", "/claims", "alice", json=claim_body(pol, policy_id=pending["id"])), 422, error="POLICY_NOT_ACTIVE")
    before = (date.fromisoformat(pol["start_date"]) - timedelta(days=1)).isoformat()
    c.expect(c.gw("POST", "/claims", "alice", json=claim_body(pol, incident_date=before)), 422, error="INCIDENT_OUTSIDE_COVERAGE_PERIOD")
    c.expect(c.gw("POST", "/claims", "alice", json=claim_body(pol, amount=500_001)), 422, error="CLAIM_EXCEEDS_COVERAGE")
    cancelled = mk_active_policy(c, "alice")
    c.expect(c.gw("POST", f"/policies/{cancelled['id']}/cancel", "alice", json={}), 200, POLICY)
    c.expect(c.gw("POST", "/claims", "alice", json=claim_body(cancelled)), 422, error="POLICY_NOT_ACTIVE")
    r = c.gw("POST", "/claims", "alice", json=claim_body(pol))
    cl = c.expect(r, 201, CLAIM)
    d = Diffs()
    d.eq("$.status", "SUBMITTED", cl["status"])
    d.eq("$.owner_user_id", c.uid("alice"), cl["owner_user_id"])
    d.eq("$.policy_snapshot", {"product_type": "AUTO", "coverage_amount_inr": 500_000, "deductible_inr": 10_000}, cl["policy_snapshot"])
    d.eq("$.status_history[].status", ["SUBMITTED"], [h["status"] for h in cl["status_history"]])
    d.eq("$.approved_amount_inr", None, cl["approved_amount_inr"])
    d.eq("$.payout_id", None, cl["payout_id"])
    d.eq("$.reviewer_user_id", None, cl["reviewer_user_id"])
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", f"/claims/{cl['id']}", "bob"), 404, error="NOT_FOUND")
    c.expect(c.gw("GET", f"/claims/{cl['id']}", "alice"), 200, CLAIM)
    c.expect(c.gw("GET", f"/claims/{cl['id']}", "admin"), 200, CLAIM)
    c.expect(c.gw("GET", f"/claims/{uuid.uuid4()}", "alice"), 404, error="NOT_FOUND")


@check("contract.claims.transitions", service="claims", ref="02 §4; 04 §3.1 state machine, §3.2 payable", title="409 on invalid transitions, 403 CLIENT, approve limit 422, reject rules, terminal REJECTED", needs=ALL)
def _(c: Ctx):
    pol = mk_active_policy(c, "alice")
    cl = mk_claim(c, "alice", pol)  # claimed 150_000, coverage 500_000, deductible 10_000 -> max_payable 140_000
    cid = cl["id"]
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": 1000}), 409, error="INVALID_STATE_TRANSITION")
    c.expect(c.gw("POST", f"/claims/{cid}/reject", "admin", json={"reason": "not a valid reason yet"}), 409, error="INVALID_STATE_TRANSITION")
    c.expect(c.gw("POST", f"/claims/{cid}/review", "alice", json={}), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "alice", json={"approved_amount_inr": 1000}), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", f"/claims/{cid}/reject", "alice", json={"reason": "I reject my own claim"}), 403, error="FORBIDDEN")
    c.expect(c.gw("POST", f"/claims/{uuid.uuid4()}/review", "admin", json={}), 404, error="NOT_FOUND")
    rv = c.expect(c.gw("POST", f"/claims/{cid}/review", "admin", json={"note": "starting review"}), 200, CLAIM)
    d = Diffs()
    d.eq("$.status", "UNDER_REVIEW", rv["status"])
    d.eq("$.reviewer_user_id", c.uid("admin"), rv["reviewer_user_id"])
    d.eq("$.status_history[].status", ["SUBMITTED", "UNDER_REVIEW"], [h["status"] for h in rv["status_history"]])
    if d:
        c.fail(c.gw("GET", f"/claims/{cid}", "admin"), d)
    c.expect(c.gw("POST", f"/claims/{cid}/review", "admin", json={}), 409, error="INVALID_STATE_TRANSITION")
    c.expect(c.gw("POST", f"/claims/{cid}/reject", "admin", json={"reason": "too short"}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": 140_001}), 422, error="APPROVED_AMOUNT_EXCEEDS_LIMIT")
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": 0}), 422, error="APPROVED_AMOUNT_EXCEEDS_LIMIT")
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": -5}), 422, error="VALIDATION_ERROR")
    c.expect(c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": 1.5}), 422, error="VALIDATION_ERROR")
    still = c.expect(c.gw("GET", f"/claims/{cid}", "admin"), 200, CLAIM)
    if still["status"] != "UNDER_REVIEW" or still["payout_id"] is not None:
        c.fail(c.gw("GET", f"/claims/{cid}", "admin"), [f"rejected approvals must not change the claim: status={still['status']!r}, payout_id={still['payout_id']!r}"])
    rj = c.expect(c.gw("POST", f"/claims/{cid}/reject", "admin", json={"reason": "Policy exclusion applies to this loss."}), 200, CLAIM)
    d = Diffs()
    d.eq("$.status", "REJECTED", rj["status"])
    d.eq("$.rejection_reason", "Policy exclusion applies to this loss.", rj["rejection_reason"])
    if d:
        c.fail(c.gw("GET", f"/claims/{cid}", "admin"), d)
    for action, body in (("review", {}), ("approve", {"approved_amount_inr": 1000}), ("reject", {"reason": "rejecting again, not allowed"})):
        c.expect(c.gw("POST", f"/claims/{cid}/{action}", "admin", json=body), 409, error="INVALID_STATE_TRANSITION")
    paid_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    c.expect(c.direct("claims", "POST", f"/internal/claims/{cid}/mark-paid", json={"payout_id": str(uuid.uuid4()), "paid_at": paid_at}), 409, error="INVALID_STATE_TRANSITION")
    c.expect(c.direct("claims", "POST", f"/internal/claims/{uuid.uuid4()}/mark-paid", json={"payout_id": str(uuid.uuid4()), "paid_at": paid_at}), 404, error="NOT_FOUND")


@check("contract.claims.stats_rbac", service="claims", ref="02 §4 ClaimStats; 04 §5", title="claims stats ADMIN only + consistent; admin status filter; CLIENT sees only own", needs=ALL)
def _(c: Ctx):
    r = c.gw("GET", "/claims/stats", "admin")
    s = c.expect(r, 200, CLAIM_STATS)
    d = Diffs()
    d.eq("sum(by_status)", s["total"], sum(s["by_status"].values()))
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", "/claims/stats", "alice"), 403, error="FORBIDDEN")
    flt = c.expect(c.gw("GET", "/claims", "admin", params={"status": "REJECTED", "page_size": 100}), 200, page(CLAIM))
    if any(i["status"] != "REJECTED" for i in flt["items"]):
        c.fail(c.gw("GET", "/claims", "admin", params={"status": "REJECTED"}), ["filter status=REJECTED returned other statuses"])
    mine = c.expect(c.gw("GET", "/claims", "bob", params={"page_size": 100}), 200, page(CLAIM))
    if any(i["owner_user_id"] != c.uid("bob") for i in mine["items"]):
        c.fail(c.gw("GET", "/claims", "bob"), ["CLIENT claim list leaked another user's claims"])


# ==========================================================================================================
# 8. CONTRACT - notify & audit (02 §6-7)
# ==========================================================================================================
@check("contract.notify.events_roundtrip", service="notify", ref="02 §6 POST /internal/events, GET /audit/events", title="event validation 422; audit stored with request_id; notification only when recipient+notification", needs=ALL)
def _(c: Ctx):
    base = probe_body(c)
    cases = {"bad_event_type": {"event_type": "bad type"}, "bad_actor_role": {"actor_role": "GOD"}, "bad_entity_type": {"entity_type": "THING"},
             "empty_summary": {"summary": ""}, "title_too_long": {"recipient_user_id": c.uid("carol"), "notification": {"title": "x" * 101, "message": "m"}},
             "extra_field": {"secret": "x"}, "data_too_big": {"data": {"blob": "x" * 5000}}}
    for label, over in cases.items():
        r = c.direct("notify", "POST", "/internal/events", json={**base, **over})
        try:
            c.expect(r, 422, error="VALIDATION_ERROR")
        except CheckFailure as e:
            raise CheckFailure(f"case '{label}':\n    {e}") from None
    c.expect(c.direct("notify", "POST", "/internal/events", key=None, json=base), 401, error="UNAUTHENTICATED")
    r, ev = probe_event(c)
    ack = c.expect(r, 201, EVENT_ACK)
    if ack["notification_id"] is not None:
        c.fail(r, ["$.notification_id: expected null when no recipient/notification supplied"])
    rid = r.request.headers["x-request-id"]
    only_rcpt = c.expect(probe_event(c, recipient_user_id=c.uid("carol"))[0], 201, EVENT_ACK)
    only_note = c.expect(probe_event(c, notification={"title": "t", "message": "m"})[0], 201, EVENT_ACK)
    if only_rcpt["notification_id"] is not None or only_note["notification_id"] is not None:
        c.fail(r, ["notification must be created iff BOTH recipient_user_id and notification are non-null"])
    r2, _ = probe_event(c, recipient_user_id=c.uid("carol"), notification={"title": "Probe", "message": "verify_local roundtrip"})
    ack2 = c.expect(r2, 201, EVENT_ACK)
    if ack2["notification_id"] is None:
        c.fail(r2, ["$.notification_id: expected a UUID when recipient_user_id and notification are both set"])

    def read_audit():
        got = c.expect(c.gw("GET", f"/audit/events/{ack['audit_event_id']}", "admin"), 200, AUDIT_EVENT)
        d = Diffs()
        d.eq("$.request_id", rid, got["request_id"])
        d.eq("$.event_type", "HARNESS_PROBE", got["event_type"])
        d.eq("$.entity_id", ev["entity_id"], got["entity_id"])
        d.eq("$.data", ev["data"], got["data"])
        if d:
            c.fail(c.gw("GET", f"/audit/events/{ack['audit_event_id']}", "admin"), d)
        return got
    read_audit()
    lst = c.expect(c.gw("GET", "/audit/events", "admin", params={"entity_id": ev["entity_id"]}), 200, page(AUDIT_EVENT))
    if lst["total"] != 1:
        c.fail(c.gw("GET", "/audit/events", "admin", params={"entity_id": ev["entity_id"]}), [f"$.total with entity_id filter: expected 1, got {lst['total']}"])
    far = c.gw("GET", "/audit/events", "admin", params={"from": "2999-01-01T00:00:00.000Z"})
    if c.expect(far, 200, page(AUDIT_EVENT))["total"] != 0:
        c.fail(far, ["filter from=2999-... must return no events"])
    c.expect(c.gw("GET", "/audit/events", "admin", params={"from": "not-a-date"}), 422, error="VALIDATION_ERROR")
    c.state["carol_notification_id"] = ack2["notification_id"]


@check("contract.notify.rbac_and_scoping", service="notify", ref="02 §6 notifications; 04 §5", title="CLIENT 403 on audit; notifications scoped per user; mark-read idempotent; read-all", needs=ALL)
def _(c: Ctx):
    c.expect(c.gw("GET", "/audit/events", "alice"), 403, error="FORBIDDEN")
    c.expect(c.gw("GET", f"/audit/events/{uuid.uuid4()}", "alice"), 403, error="FORBIDDEN")
    c.expect(c.gw("GET", f"/audit/events/{uuid.uuid4()}", "admin"), 404, error="NOT_FOUND")
    r, _ = probe_event(c, recipient_user_id=c.uid("carol"), notification={"title": "Scoping probe", "message": "only carol should see this"})
    nid = c.expect(r, 201, EVENT_ACK)["notification_id"]
    carol = c.expect(c.gw("GET", "/notifications", "carol", params={"page_size": 100}), 200, notif_page(NOTIFICATION))
    bob = c.expect(c.gw("GET", "/notifications", "bob", params={"page_size": 100}), 200, notif_page(NOTIFICATION))
    d = Diffs()
    d.true("carol sees her notification", any(n["id"] == nid for n in carol["items"]), "present")
    d.true("carol's list only has her own", all(n["user_id"] == c.uid("carol") for n in carol["items"]), "all user_id == carol")
    d.true("bob does not see carol's notification", all(n["id"] != nid for n in bob["items"]), "absent")
    d.true("carol unread_count >= 1", carol["unread_count"] >= 1, ">= 1", carol["unread_count"])
    if d:
        c.fail(c.gw("GET", "/notifications", "bob"), d)
    c.expect(c.gw("POST", f"/notifications/{nid}/read", "bob"), 404, error="NOT_FOUND")
    for _i in range(2):  # idempotent
        n = c.expect(c.gw("POST", f"/notifications/{nid}/read", "carol"), 200, NOTIFICATION)
        d = Diffs()
        d.eq("$.read", True, n["read"])
        d.true("$.read_at set", n["read_at"] is not None, "ISO datetime")
        if d:
            c.fail(c.gw("POST", f"/notifications/{nid}/read", "carol"), d)
    c.expect(c.gw("POST", "/notifications/read-all", "carol"), 200, obj({"updated": integer(0)}))
    after = c.expect(c.gw("GET", "/notifications", "carol", params={"unread": "true"}), 200, notif_page(NOTIFICATION))
    d = Diffs()
    d.eq("unread_count after read-all", 0, after["unread_count"])
    d.true("unread=true filter returns only unread", all(n["read"] is False for n in after["items"]), "all read == false")
    if d:
        c.fail(c.gw("GET", "/notifications", "carol", params={"unread": "true"}), d)
    c.expect(c.gw("POST", f"/notifications/{uuid.uuid4()}/read", "carol"), 404, error="NOT_FOUND")


@check("contract.notify.audit_immutable", service="notify", ref="02 §6 (append-only); 03 §6", title="no update/delete route exists for audit events", needs=ALL)
def _(c: Ctx):
    r, _ = probe_event(c)
    eid = c.expect(r, 201, EVENT_ACK)["audit_event_id"]
    for method in ("DELETE", "PUT", "PATCH"):
        rr = c.gw(method, f"/audit/events/{eid}", "admin", json={} if method != "DELETE" else None)
        if rr.status_code not in (404, 405):
            c.fail(rr, [f"{method} /audit/events/{{id}}: expected 404 or 405 (no such route), got {rr.status_code}"])
    c.expect(c.gw("GET", f"/audit/events/{eid}", "admin"), 200, AUDIT_EVENT)


# ==========================================================================================================
# 9. JOURNEY - CLIENT: login -> quote -> buy policy -> pay -> file claim   (no signup: seeded users, 03 §1)
# ==========================================================================================================
@step("client", 1, "login", service="gateway", ref="02 §1", title="CLIENT logs in (alice)")
def _(c: Ctx):
    c.token("alice")


@step("client", 2, "me", service="gateway", ref="02 §1", title="GET /auth/me is alice/CLIENT")
def _(c: Ctx):
    me = c.expect(c.gw("GET", "/auth/me", "alice"), 200, USER)
    if me["id"] != c.uid("alice") or me["role"] != "CLIENT":
        c.fail(c.gw("GET", "/auth/me", "alice"), [f"expected alice/CLIENT, got {me['id']}/{me['role']}"])


@step("client", 3, "quote", service="policy", ref="02 §2; 04 §1.5 vector 1", title="AUTO quote: score 33, LOW, premium INR 6,000, valid 24h")
def _(c: Ctx):
    q = mk_quote(c, "alice", AUTO_Q)
    d = Diffs()
    d.eq("$.status", "QUOTED", q["status"])
    d.eq("$.risk_score", 33, q["risk_score"])
    d.eq("$.risk_tier", "LOW", q["risk_tier"])
    d.eq("$.annual_premium_inr", 6_000, q["annual_premium_inr"])
    d.eq("expires_at - created_at (s)", 86_400, int((parse_dt(q["expires_at"]) - parse_dt(q["created_at"])).total_seconds()))
    if d:
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), d)
    c.state["quote"] = q


@step("client", 4, "get_quote", service="policy", ref="02 §2", title="GET /quotes/{id} returns the same quote")
def _(c: Ctx):
    q = c.state["quote"]
    got = c.expect(c.gw("GET", f"/quotes/{q['id']}", "alice"), 200, QUOTE)
    if got != q:
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), [f"stored quote differs from created quote: {k}" for k in q if got.get(k) != q[k]])


@step("client", 5, "buy_policy", service="policy", ref="02 §2 POST /policies; 01 §6", title="buy -> policy PENDING_PAYMENT, quote CONVERTED")
def _(c: Ctx):
    q = c.state["quote"]
    r = c.gw("POST", "/policies", "alice", json={"quote_id": q["id"]})
    p = c.expect(r, 201, POLICY)
    d = Diffs()
    d.eq("$.status", "PENDING_PAYMENT", p["status"])
    d.eq("$.owner_user_id", c.uid("alice"), p["owner_user_id"])
    d.eq("$.annual_premium_inr", q["annual_premium_inr"], p["annual_premium_inr"])
    d.eq("$.coverage_amount_inr", AUTO_Q["coverage_amount_inr"], p["coverage_amount_inr"])
    d.eq("$.start_date", None, p["start_date"])
    if d:
        c.fail(r, d)
    now_q = c.expect(c.gw("GET", f"/quotes/{q['id']}", "alice"), 200, QUOTE)
    if now_q["status"] != "CONVERTED":
        c.fail(c.gw("GET", f"/quotes/{q['id']}", "alice"), [f"quote.status after purchase: expected 'CONVERTED', got {now_q['status']!r}"])
    c.state["policy"] = p


@step("client", 6, "invoice", service="billing", ref="02 §5; 04 §4", title="invoice OPEN = premium, due in 14 days")
def _(c: Ctx):
    p = c.state["policy"]
    inv = c.expect(c.gw("GET", f"/billing/invoices/{p['invoice_id']}", "alice"), 200, INVOICE)
    d = Diffs()
    d.eq("$.status", "OPEN", inv["status"])
    d.eq("$.amount_inr", p["annual_premium_inr"], inv["amount_inr"])
    d.eq("$.policy_id", p["id"], inv["policy_id"])
    d.eq("$.owner_user_id", c.uid("alice"), inv["owner_user_id"])
    d.eq("$.due_date", (parse_dt(inv["created_at"]).date() + timedelta(days=14)).isoformat(), inv["due_date"])
    if d:
        c.fail(c.gw("GET", f"/billing/invoices/{p['invoice_id']}", "alice"), d)
    c.state["invoice"] = inv


@step("client", 7, "pay", service="billing", ref="02 §5 pay; 01 §5", title="pay invoice -> PAID, payment SUCCEEDED, policy synced")
def _(c: Ctx):
    inv = c.state["invoice"]
    r = c.gw("POST", f"/billing/invoices/{inv['id']}/pay", "alice", json={"payment_method": {"type": "CARD", "token": "tok_visa"}})
    res = c.expect(r, 200, PAY_RESPONSE)
    d = Diffs()
    d.eq("$.invoice.status", "PAID", res["invoice"]["status"])
    d.eq("$.invoice.policy_synced", True, res["invoice"]["policy_synced"])
    d.eq("$.payment.status", "SUCCEEDED", res["payment"]["status"])
    d.eq("$.payment.amount_inr", inv["amount_inr"], res["payment"]["amount_inr"])
    if d:
        c.fail(r, d)
    c.state["paid"] = res


@step("client", 8, "policy_active", service="policy", ref="04 §2 term", title="policy ACTIVE; start = UTC date(paid_at); end = start + 364d")
def _(c: Ctx):
    p = c.state["policy"]
    r = c.gw("GET", f"/policies/{p['id']}", "alice")
    now_p = c.expect(r, 200, POLICY)
    d = Diffs()
    d.eq("$.status", "ACTIVE", now_p["status"])
    d.eq("$.start_date", c.state["paid"]["invoice"]["paid_at"][:10], now_p["start_date"])
    if now_p["start_date"]:
        d.eq("$.end_date", (date.fromisoformat(now_p["start_date"]) + timedelta(days=364)).isoformat(), now_p["end_date"])
    if d:
        c.fail(r, d)
    c.state["policy"] = now_p


@step("client", 9, "notified_policy_active", service="notify", ref="02 §7 POLICY_ACTIVATED", title="notification POLICY_ACTIVATED arrives for alice")
def _(c: Ctx):
    pid = c.state["policy"]["id"]

    def look():
        r = c.gw("GET", "/notifications", "alice", params={"page_size": 100})
        n = c.expect(r, 200, notif_page(NOTIFICATION))
        if not any(x["event_type"] == "POLICY_ACTIVATED" and x["entity_id"] == pid for x in n["items"]):
            c.fail(r, [f"expected a notification event_type=POLICY_ACTIVATED entity_id={pid} within 6 s (best-effort async, 01 §5)"])
    eventually(look)


@step("client", 10, "file_claim", service="claims", ref="02 §4 POST /claims; 04 §3", title="file claim INR 150,000 -> SUBMITTED with policy snapshot")
def _(c: Ctx):
    p = c.state["policy"]
    r = c.gw("POST", "/claims", "alice", json=claim_body(p, 150_000))
    cl = c.expect(r, 201, CLAIM)
    d = Diffs()
    d.eq("$.status", "SUBMITTED", cl["status"])
    d.eq("$.policy_id", p["id"], cl["policy_id"])
    d.eq("$.claimed_amount_inr", 150_000, cl["claimed_amount_inr"])
    d.eq("$.policy_snapshot", {"product_type": "AUTO", "coverage_amount_inr": 500_000, "deductible_inr": 10_000}, cl["policy_snapshot"])
    d.eq("$.status_history[].status", ["SUBMITTED"], [h["status"] for h in cl["status_history"]])
    if d:
        c.fail(r, d)
    c.state["claim"] = cl


@step("client", 11, "list_claims", service="claims", ref="02 §4 GET /claims", title="claim appears in alice's list (filter policy_id)")
def _(c: Ctx):
    cl = c.state["claim"]
    r = c.gw("GET", "/claims", "alice", params={"policy_id": cl["policy_id"]})
    lst = c.expect(r, 200, page(CLAIM))
    if not any(i["id"] == cl["id"] for i in lst["items"]):
        c.fail(r, [f"$.items: expected claim {cl['id']} in the list"])


@step("client", 12, "notified_claim_submitted", service="notify", ref="02 §7 CLAIM_SUBMITTED", title="notification CLAIM_SUBMITTED arrives for alice")
def _(c: Ctx):
    cid = c.state["claim"]["id"]

    def look():
        r = c.gw("GET", "/notifications", "alice", params={"page_size": 100})
        n = c.expect(r, 200, notif_page(NOTIFICATION))
        if not any(x["event_type"] == "CLAIM_SUBMITTED" and x["entity_id"] == cid for x in n["items"]):
            c.fail(r, [f"expected a notification event_type=CLAIM_SUBMITTED entity_id={cid} within 6 s"])
    eventually(look)


@step("client", 13, "isolation", service="gateway", ref="CLAUDE.md RBAC (CLIENT on foreign resource -> 404)", title="bob cannot see alice's policy / invoice / claim")
def _(c: Ctx):
    for path in (f"/policies/{c.state['policy']['id']}", f"/billing/invoices/{c.state['invoice']['id']}", f"/claims/{c.state['claim']['id']}"):
        c.expect(c.gw("GET", path, "bob"), 404, error="NOT_FOUND")


# ==========================================================================================================
# 10. JOURNEY - ADMIN: login -> inspect risk -> review -> approve claim -> payout -> audit log
#     (runs after the CLIENT journey: it works on alice's claim)
# ==========================================================================================================
_PREV["admin"] = _PREV["client"]


@step("admin", 1, "login", service="gateway", ref="02 §1", title="ADMIN logs in")
def _(c: Ctx):
    c.token("admin")


@step("admin", 2, "inspect_risk", service="underwriting", ref="02 §3; 04 §1", title="inspect the quote's risk assessment (score, factors, premium breakdown)")
def _(c: Ctx):
    q = c.state["quote"]
    r = c.gw("GET", f"/underwriting/assessments/{q['assessment_id']}", "admin")
    a = c.expect(r, 200, ASSESSMENT)
    score, factors = ref_score("AUTO", 30, 0, AUTO_Q["risk_attributes"])
    d = Diffs()
    d.eq("$.risk_score", 33, a["risk_score"])
    d.eq("$.risk_tier", "LOW", a["risk_tier"])
    d.eq("$.decision", "APPROVED", a["decision"])
    d.eq("$.annual_premium_inr", q["annual_premium_inr"], a["annual_premium_inr"])
    d.eq("$.input", {k: q[k] for k in QUOTE_INPUT}, a["input"])
    d.eq("$.factors", [{"code": k, "points": v} for k, v in factors], a["factors"])
    d.eq("$.requested_by_user_id", c.uid("alice"), a["requested_by_user_id"])
    d.eq("reference score", score, a["risk_score"])
    if d:
        c.fail(r, d)


@step("admin", 3, "stats", service="policy", ref="02 §2/§4 stats", title="policy + claim stats reflect the new data")
def _(c: Ctx):
    ps = c.expect(c.gw("GET", "/policies/stats", "admin"), 200, POLICY_STATS)
    cs = c.expect(c.gw("GET", "/claims/stats", "admin"), 200, CLAIM_STATS)
    d = Diffs()
    d.true("policy stats active >= 1", ps["by_status"]["ACTIVE"] >= 1, ">= 1", ps["by_status"]["ACTIVE"])
    d.true("claim stats SUBMITTED >= 1", cs["by_status"]["SUBMITTED"] >= 1, ">= 1", cs["by_status"]["SUBMITTED"])
    d.true("claim stats total_claimed_inr >= 150000", cs["total_claimed_inr"] >= 150_000, ">= 150000", cs["total_claimed_inr"])
    if d:
        c.fail(c.gw("GET", "/claims/stats", "admin"), d)


@step("admin", 4, "queue", service="claims", ref="02 §4 GET /claims", title="claim is in the SUBMITTED queue")
def _(c: Ctx):
    cid = c.state["claim"]["id"]
    r = c.gw("GET", "/claims", "admin", params={"status": "SUBMITTED", "page_size": 100})
    lst = c.expect(r, 200, page(CLAIM))
    if not any(i["id"] == cid for i in lst["items"]):
        c.fail(r, [f"$.items: expected claim {cid} in the SUBMITTED queue"])


@step("admin", 5, "review", service="claims", ref="04 §3.1", title="review: SUBMITTED -> UNDER_REVIEW")
def _(c: Ctx):
    cid = c.state["claim"]["id"]
    r = c.gw("POST", f"/claims/{cid}/review", "admin", json={"note": "journey: starting review"})
    cl = c.expect(r, 200, CLAIM)
    d = Diffs()
    d.eq("$.status", "UNDER_REVIEW", cl["status"])
    d.eq("$.reviewer_user_id", c.uid("admin"), cl["reviewer_user_id"])
    if d:
        c.fail(r, d)


@step("admin", 6, "approve", service="claims", ref="04 §3.2 payable; 01 §6 call E", title="approve INR 140,000 (= 150,000 - 10,000 deductible) -> APPROVED + payout")
def _(c: Ctx):
    cid = c.state["claim"]["id"]
    r = c.gw("POST", f"/claims/{cid}/approve", "admin", json={"approved_amount_inr": 140_000, "note": "journey: approved"})
    cl = c.expect(r, 200, CLAIM)
    d = Diffs()
    d.eq("$.status", "APPROVED", cl["status"])
    d.eq("$.approved_amount_inr", 140_000, cl["approved_amount_inr"])
    d.true("$.payout_id set", cl["payout_id"] is not None, "UUID")
    if d:
        c.fail(r, d)
    c.state["payout_id"] = cl["payout_id"]


@step("admin", 7, "payout_pending", service="billing", ref="02 §5 payouts; idempotent internal create", title="payout PENDING INR 140,000; alice can see it, bob cannot; internal create is idempotent")
def _(c: Ctx):
    pid, cl = c.state["payout_id"], c.state["claim"]
    r = c.gw("GET", f"/billing/payouts/{pid}", "admin")
    po = c.expect(r, 200, PAYOUT)
    d = Diffs()
    d.eq("$.status", "PENDING", po["status"])
    d.eq("$.amount_inr", 140_000, po["amount_inr"])
    d.eq("$.claim_id", cl["id"], po["claim_id"])
    d.eq("$.owner_user_id", c.uid("alice"), po["owner_user_id"])
    d.eq("$.claim_synced", False, po["claim_synced"])
    if d:
        c.fail(r, d)
    c.expect(c.gw("GET", f"/billing/payouts/{pid}", "alice"), 200, PAYOUT)
    c.expect(c.gw("GET", f"/billing/payouts/{pid}", "bob"), 404, error="NOT_FOUND")
    rr = c.direct("billing", "POST", "/internal/payouts", json={"claim_id": cl["id"], "policy_id": cl["policy_id"], "owner_user_id": c.uid("alice"), "amount_inr": 140_000})
    again = c.expect(rr, 200, PAYOUT)
    if again["id"] != pid:
        c.fail(rr, [f"idempotency on claim_id: expected existing payout {pid}, got {again['id']}"])


@step("admin", 8, "disburse", service="billing", ref="02 §5 disburse; 01 §5 commit-then-sync", title="disburse -> payout PAID, claim synced")
def _(c: Ctx):
    pid = c.state["payout_id"]
    r = c.gw("POST", f"/billing/payouts/{pid}/disburse", "admin")
    po = c.expect(r, 200, PAYOUT)
    d = Diffs()
    d.eq("$.status", "PAID", po["status"])
    d.eq("$.claim_synced", True, po["claim_synced"])
    d.true("$.paid_at set", po["paid_at"] is not None, "ISO datetime")
    if d:
        c.fail(r, d)


@step("admin", 9, "claim_paid", service="claims", ref="04 §3.1", title="claim is PAID; history = SUBMITTED, UNDER_REVIEW, APPROVED, PAID")
def _(c: Ctx):
    cid = c.state["claim"]["id"]
    r = c.gw("GET", f"/claims/{cid}", "admin")
    cl = c.expect(r, 200, CLAIM)
    d = Diffs()
    d.eq("$.status", "PAID", cl["status"])
    d.eq("$.status_history[].status", ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "PAID"], [h["status"] for h in cl["status_history"]])
    if cl["status_history"]:
        d.eq("$.status_history[-1].changed_by_user_id (SYSTEM)", None, cl["status_history"][-1]["changed_by_user_id"])
    if d:
        c.fail(r, d)


@step("admin", 10, "ledger", service="billing", ref="04 §4 postings", title="ledger: premium (DEBIT CASH/CREDIT PREMIUM_REVENUE 6,000) and payout (DEBIT CLAIMS_EXPENSE/CREDIT CASH 140,000)")
def _(c: Ctx):
    def rows(ref_type, ref_id):
        r = c.gw("GET", "/billing/ledger", "admin", params={"ref_type": ref_type, "ref_id": ref_id, "page_size": 100})
        return r, c.expect(r, 200, page(LEDGER_ENTRY))["items"]

    for ref_type, ref_id, amount, debit, credit in (("INVOICE", c.state["invoice"]["id"], 6_000, "CASH", "PREMIUM_REVENUE"),
                                                     ("PAYOUT", c.state["payout_id"], 140_000, "CLAIMS_EXPENSE", "CASH")):
        r, items = rows(ref_type, ref_id)
        d = Diffs()
        d.eq(f"{ref_type} ledger rows", 2, len(items))
        got = {(e["direction"], e["account"]): e["amount_inr"] for e in items}
        d.eq(f"{ref_type} postings", {("DEBIT", debit): amount, ("CREDIT", credit): amount}, got)
        d.eq(f"{ref_type} txn_id shared", 1, len({e["txn_id"] for e in items}))
        if d:
            c.fail(r, d)


@step("admin", 11, "summary", service="billing", ref="04 §4 summary", title="billing summary: collected >= 6,000, paid >= 140,000, net = collected - paid")
def _(c: Ctx):
    r = c.gw("GET", "/billing/summary", "admin")
    s = c.expect(r, 200, BILLING_SUMMARY)
    d = Diffs()
    d.true("premiums_collected_inr >= 6000", s["premiums_collected_inr"] >= 6_000, ">= 6000", s["premiums_collected_inr"])
    d.true("claims_paid_inr >= 140000", s["claims_paid_inr"] >= 140_000, ">= 140000", s["claims_paid_inr"])
    d.eq("net_position_inr", s["premiums_collected_inr"] - s["claims_paid_inr"], s["net_position_inr"])
    if d:
        c.fail(r, d)


@step("admin", 12, "audit_trail", service="notify", ref="02 §7 event catalog", title="audit log has the full trail: claim, payout, policy and login events")
def _(c: Ctx):
    wanted = [("CLAIM", c.state["claim"]["id"], {"CLAIM_SUBMITTED", "CLAIM_UNDER_REVIEW", "CLAIM_APPROVED", "CLAIM_PAID"}),
              ("PAYOUT", c.state["payout_id"], {"PAYOUT_CREATED", "PAYOUT_DISBURSED"}),
              ("POLICY", c.state["policy"]["id"], {"POLICY_CREATED", "POLICY_ACTIVATED"})]

    def look():
        for etype, eid, need in wanted:
            r = c.gw("GET", "/audit/events", "admin", params={"entity_type": etype, "entity_id": eid, "page_size": 100})
            ev = c.expect(r, 200, page(AUDIT_EVENT))["items"]
            d = Diffs()
            have = {e["event_type"] for e in ev}
            d.true(f"{etype} {eid[:8]} events include {sorted(need)}", need <= have, f"superset of {sorted(need)}", sorted(have))
            stamps = [e["created_at"] for e in ev]
            d.eq(f"{etype} events newest-first", sorted(stamps, reverse=True), stamps)
            if d:
                c.fail(r, d)
    eventually(look)
    r = c.gw("GET", "/audit/events", "admin", params={"event_type": "AUTH_LOGIN_SUCCEEDED", "actor_user_id": c.uid("admin")})
    lg = c.expect(r, 200, page(AUDIT_EVENT))
    if lg["total"] < 1:
        c.fail(r, ["expected >= 1 AUTH_LOGIN_SUCCEEDED audit event for the admin (gateway -> Notify, call G)"])


@step("admin", 13, "double_disburse", service="billing", ref="02 §5 PAYOUT_ALREADY_DISBURSED", title="disbursing again -> 409 PAYOUT_ALREADY_DISBURSED")
def _(c: Ctx):
    c.expect(c.gw("POST", f"/billing/payouts/{c.state['payout_id']}/disburse", "admin"), 409, error="PAYOUT_ALREADY_DISBURSED")


@step("admin", 14, "client_notified", service="notify", ref="02 §7 CLAIM_APPROVED / CLAIM_PAID", title="alice was notified of approval and payment")
def _(c: Ctx):
    cid = c.state["claim"]["id"]

    def look():
        r = c.gw("GET", "/notifications", "alice", params={"page_size": 100})
        n = c.expect(r, 200, notif_page(NOTIFICATION))
        have = {x["event_type"] for x in n["items"] if x["entity_id"] == cid}
        miss = {"CLAIM_UNDER_REVIEW", "CLAIM_APPROVED", "CLAIM_PAID"} - have
        if miss:
            c.fail(r, [f"missing notifications for claim {cid}: {sorted(miss)}"])
    eventually(look)


# ==========================================================================================================
# Runner
# ==========================================================================================================
def self_test() -> int:
    errs: list[str] = []

    def must(name: str, ok: bool, extra: str = ""):
        if not ok:
            errs.append(f"{name} {extra}".strip())

    for name, payload, score, tier, premium in VECTORS:  # formula vs vectors
        s, _f = ref_score(payload["product_type"], payload["applicant_age"], payload["prior_claims_count"], payload["risk_attributes"])
        pr = ref_premium(payload["product_type"], payload["coverage_amount_inr"], payload["deductible_inr"], s)
        must(f"vector {name} score", s == score, f"{s}!={score}")
        must(f"vector {name} tier", ref_tier(s)[0] == tier)
        must(f"vector {name} premium", (pr[0] if pr else None) == premium, f"{pr}!={premium}")
    out: list = []
    ASSESSMENT({"id": str(uuid.uuid4()), "requested_by_user_id": USERS["alice"]["id"], "input": AUTO_Q, "risk_score": 33, "risk_tier": "LOW",
                "decision": "APPROVED", "factors": [{"code": "BASE", "points": 20}], "annual_premium_inr": 6000,
                "premium_breakdown": {"base_rate_bps": 120, "tier_multiplier_bps": 10000, "deductible_factor_bps": 10000},
                "created_at": "2026-12-01T10:15:30.123Z"}, "$", out)
    must("valid Assessment passes", not out, "; ".join(out))
    out = []
    ASSESSMENT({"id": "nope", "risk_score": 101, "annual_premium_inr": 60.5, "extra": 1}, "$", out)
    must("invalid Assessment reports diffs", len(out) >= 5, str(out))
    out = []
    walk({"annual_premium_cents": 1, "amount_inr": 1.5, "currency": "USD", "policy_number": "POL-ZZZZZZZZ", "id": "aaaaaaaa-0000-4000-8000-000000000000",
          "created_at": "2026-12-01", "owner_user_id": "x"}, "$", out)
    must("walker flags legacy cents, float money, USD, bad display number, bad ts, bad uuid", len(out) == 6, str(out))
    out = []
    ERROR({"error": {"code": "NOT_FOUND", "message": "x"}}, "$", out)
    must("valid error shape", not out, str(out))
    out = []
    ERROR({"detail": "Not Found"}, "$", out)
    must("FastAPI default body is rejected", bool(out))
    d = Diffs()
    d.eq("a", 1, 1)
    d.eq("b", {"x": 1}, {"x": 2})
    must("Diffs.eq", len(d) == 1)
    tok = forge_jwt({"sub": "x"}, alg="none")
    must("forge_jwt none", tok.endswith("."))
    ids = [c.id for c in REG]
    must("unique check ids", len(ids) == len(set(ids)))
    for ch in REG:
        for dep in ch.deps:
            must(f"dep {dep} of {ch.id} registered", dep in ids)
    if errs:
        print("SELF-TEST FAILED:\n  - " + "\n  - ".join(errs))
        return 1
    print(f"self-test OK: {len(VECTORS)} vectors match 04 formula, {len(REG)} checks registered, schemas/walker behave")
    return 0


def select_checks(args) -> list[Check]:
    by_id = {c.id: c for c in REG}
    if args.only:
        chosen = [c for c in REG if any(fnmatch.fnmatch(c.id, pat) for pat in args.only)]
    else:
        chosen = [c for c in REG if args.suite in ("all", c.id.split(".")[0])]
    if args.service:
        chosen = [c for c in chosen if c.service == args.service]
    need: set[str] = set()

    def add(c: Check):
        if c.id in need:
            return
        need.add(c.id)
        for d in c.deps:
            add(by_id[d])
    for c in chosen:
        add(c)
    return [c for c in REG if c.id in need]


def main(argv: list[str] | None = None, transport: httpx.BaseTransport | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="Verify the local Insurance stack against context/02-api-contracts.md")
    ap.add_argument("--suite", choices=["all", "health", "contract", "journey"], default="all")
    ap.add_argument("--only", action="append", help="fnmatch glob on check ids (repeatable); dependencies are added automatically")
    ap.add_argument("--service", choices=ALL, help="only checks whose primary service is this one")
    ap.add_argument("--list", action="store_true", help="list check ids and exit")
    ap.add_argument("--self-test", action="store_true", help="validate schemas/vectors offline and exit")
    ap.add_argument("--allow-blocked", action="store_true", help="exit 0 when nothing failed but some checks were blocked")
    ap.add_argument("--host", default=HOST)
    args = ap.parse_args(argv)

    if args.self_test:
        return self_test()
    sel = select_checks(args)
    if args.list:
        for c in sel:
            print(f"{c.id:58s} [{c.service}] {c.title}")
        return 0
    if not sel:
        print("No checks selected.")
        return 2

    http = httpx.Client(timeout=10.0, follow_redirects=False, transport=transport)
    ctx = Ctx(http, args.host)
    def probe(svc: str) -> int | None:  # HTTP status, or None when nothing answers
        try:
            return http.get(f"http://{args.host}:{PORTS[svc]}/health", timeout=3.0).status_code
        except httpx.HTTPError:
            return None
    with ThreadPoolExecutor(max_workers=len(ALL)) as pool:  # parallel: a dead port costs ~2 s, not 2 s per service
        codes = dict(zip(ALL, pool.map(probe, ALL)))
    up: dict[str, bool] = {s: codes[s] == 200 for s in ALL}
    ctx.state["unreachable"] = {s for s in ALL if codes[s] is None}  # running-but-unhealthy (e.g. 503) is NOT in here
    print(f"verify_local: {len(sel)} checks | host={args.host} | services up: "
          + ", ".join(f"{s}:{PORTS[s]}={'UP' if up[s] else 'DOWN'}" for s in ALL))
    print("=" * 100)

    status: dict[str, str] = {}
    counts = {"PASS": 0, "FAIL": 0, "BLOCKED": 0}
    t_all = time.time()
    for ch in sel:
        blocked = [d for d in ch.deps if status.get(d) != "PASS"]
        down = [s for s in ch.needs if not up.get(s)]
        if blocked or down:
            why = f"dependency not passed: {blocked[0]}" if blocked else f"service(s) not UP (no HTTP 200 on /health): {', '.join(down)}"
            status[ch.id] = "BLOCKED"
            counts["BLOCKED"] += 1
            print(f"[BLOCKED] {ch.id}\n    {why}")
            continue
        t0 = time.time()
        try:
            ch.fn(ctx)
            status[ch.id] = "PASS"
            counts["PASS"] += 1
            print(f"[PASS]    {ch.id}  ({(time.time() - t0) * 1000:.0f} ms)")
        except CheckFailure as e:
            status[ch.id] = "FAIL"
            counts["FAIL"] += 1
            print(f"[FAIL]    {ch.id}  - {ch.title}\n    contract: context/{ch.ref.replace(SECT, 'sec ')}\n    {e}")
        except Exception as e:  # a bug in the harness or an unexpected payload shape: still a hard failure
            status[ch.id] = "FAIL"
            counts["FAIL"] += 1
            print(f"[FAIL]    {ch.id}  - {ch.title}\n    contract: context/{ch.ref.replace(SECT, 'sec ')}\n    unexpected {type(e).__name__}: {e}")
    print("=" * 100)
    print(f"{counts['PASS']} passed, {counts['FAIL']} failed, {counts['BLOCKED']} blocked  ({time.time() - t_all:.1f}s)")
    if counts["FAIL"]:
        print("RESULT: FAIL - fix the services above (never edit context/ or this script to make a check pass). "
              "'transport error' = the service is not running.")
        return 1
    if counts["BLOCKED"] and not args.allow_blocked:
        print("RESULT: INCOMPLETE - some checks were blocked (start the missing services / fix the failing dependency).")
        return 2
    print("RESULT: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
