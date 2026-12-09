"""Test doubles.

InMemoryRepository - same semantics as repo/sql.py: one global lock per transaction (a coarse stand-in for the
    `FOR UPDATE` row lock, so concurrent pays serialise), all-or-nothing rollback, UNIQUE(policy_id/claim_id),
    the table CHECKs, and NO way to update or delete a ledger row.

FakePeers - in-process Policy (C), Claims (F) and Notify (G) served through `httpx.MockTransport`, so the REAL
    client code (headers, timeouts -> 504, connection errors / 5xx / 4xx / bad bodies -> 502) is exercised.
    Responses use the exact shapes from 02 §2 (Policy), §4 (Claim) and §6 (EventAck). Each peer has a `mode`:
    "ok" | "down" (connection refused) | "timeout" | "error500" | "garbage" (200 with a non-contract body).
"""

import copy
import json
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from typing import Any

import httpx

from app.domain.summary import Totals, totals_from_rows
from app.domain.timeutil import to_iso, utc_now
from app.repo.base import InvoiceFilter, LedgerFilter, PayoutFilter, Row

POLICY_URL = "http://policy.test"
CLAIMS_URL = "http://claims.test"
NOTIFY_URL = "http://notify.test"


# ==================================================================================================================
# Storage
# ==================================================================================================================
def _newest_first(rows: list[Row]) -> list[Row]:
    return sorted(rows, key=lambda r: (r["created_at"], r["id"]), reverse=True)


def _slice(rows: list[Row], page: int, page_size: int) -> tuple[list[Row], int]:
    start = (page - 1) * page_size
    return [dict(r) for r in rows[start : start + page_size]], len(rows)


class _State:
    def __init__(self) -> None:
        self.invoices: dict[str, Row] = {}
        self.payments: list[Row] = []
        self.payouts: dict[str, Row] = {}
        self.ledger: list[Row] = []
        self.next_seq = 1


class MemoryTx:
    def __init__(self, state: _State) -> None:
        self.s = state

    # ---- invoices ------------------------------------------------------------------------------------------
    def get_invoice(self, invoice_id: str, *, for_update: bool = False) -> Row | None:
        row = self.s.invoices.get(invoice_id)
        return dict(row) if row else None

    def get_invoice_by_policy(self, policy_id: str, *, for_update: bool = False) -> Row | None:
        return next((dict(r) for r in self.s.invoices.values() if r["policy_id"] == policy_id), None)

    def insert_invoice(self, row: Row) -> bool:
        if any(r["policy_id"] == row["policy_id"] for r in self.s.invoices.values()):
            return False
        assert row["amount_inr"] > 0 and row["status"] in ("OPEN", "PAID", "VOID")
        self.s.invoices[row["id"]] = dict(row)
        return True

    def set_invoice_paid(self, invoice_id: str, paid_at: datetime) -> None:
        row = self.s.invoices[invoice_id]
        if row["status"] == "OPEN":
            row.update(status="PAID", paid_at=paid_at)

    def set_invoice_void(self, invoice_id: str) -> None:
        row = self.s.invoices[invoice_id]
        if row["status"] == "OPEN":
            row["status"] = "VOID"

    def set_invoice_synced(self, invoice_id: str) -> None:
        row = self.s.invoices[invoice_id]
        if row["status"] == "PAID":
            row["policy_synced"] = True

    def list_invoices(self, flt: InvoiceFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        rows = [
            r
            for r in self.s.invoices.values()
            if (flt.owner_user_id is None or r["owner_user_id"] == flt.owner_user_id)
            and (flt.status is None or r["status"] == flt.status)
            and (flt.policy_id is None or r["policy_id"] == flt.policy_id)
        ]
        return _slice(_newest_first(rows), page, page_size)

    def list_open_invoices_due(self, due_on_or_before, limit: int) -> list[Row]:
        rows = [r for r in self.s.invoices.values() if r["status"] == "OPEN" and r["due_date"] <= due_on_or_before]
        return [dict(r) for r in sorted(rows, key=lambda r: (r["due_date"], r["id"]))[:limit]]

    # ---- payments ------------------------------------------------------------------------------------------
    def insert_payment(self, row: Row) -> None:
        assert row["invoice_id"] in self.s.invoices, "FK payments.invoice_id"
        assert row["method_type"] == "CARD" and len(row["token_last4"]) <= 4
        self.s.payments.append(dict(row))

    def get_succeeded_payment(self, invoice_id: str) -> Row | None:
        return next(
            (dict(p) for p in self.s.payments if p["invoice_id"] == invoice_id and p["status"] == "SUCCEEDED"), None
        )

    def list_payments(self, invoice_id: str) -> list[Row]:
        return [dict(p) for p in self.s.payments if p["invoice_id"] == invoice_id]

    # ---- payouts -------------------------------------------------------------------------------------------
    def get_payout(self, payout_id: str, *, for_update: bool = False) -> Row | None:
        row = self.s.payouts.get(payout_id)
        return dict(row) if row else None

    def get_payout_by_claim(self, claim_id: str) -> Row | None:
        return next((dict(r) for r in self.s.payouts.values() if r["claim_id"] == claim_id), None)

    def insert_payout(self, row: Row) -> bool:
        if any(r["claim_id"] == row["claim_id"] for r in self.s.payouts.values()):
            return False
        assert row["amount_inr"] > 0
        self.s.payouts[row["id"]] = dict(row)
        return True

    def set_payout_paid(self, payout_id: str, paid_at: datetime) -> None:
        row = self.s.payouts[payout_id]
        if row["status"] == "PENDING":
            row.update(status="PAID", paid_at=paid_at)

    def set_payout_synced(self, payout_id: str) -> None:
        row = self.s.payouts[payout_id]
        if row["status"] == "PAID":
            row["claim_synced"] = True

    def list_payouts(self, flt: PayoutFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        rows = [
            r
            for r in self.s.payouts.values()
            if (flt.owner_user_id is None or r["owner_user_id"] == flt.owner_user_id)
            and (flt.status is None or r["status"] == flt.status)
            and (flt.claim_id is None or r["claim_id"] == flt.claim_id)
        ]
        return _slice(_newest_first(rows), page, page_size)

    # ---- ledger (append-only: no update/delete method exists) ----------------------------------------------
    def append_ledger(self, entries: list[Row]) -> list[Row]:
        out = []
        for entry in entries:
            assert entry["amount_inr"] > 0
            row = {**entry, "seq": self.s.next_seq}
            self.s.next_seq += 1
            self.s.ledger.append(row)
            out.append(dict(row))
        return out

    def list_ledger(self, flt: LedgerFilter, page: int, page_size: int) -> tuple[list[Row], int]:
        rows = [
            r
            for r in self.s.ledger
            if (flt.account is None or r["account"] == flt.account)
            and (flt.ref_type is None or r["ref_type"] == flt.ref_type)
            and (flt.ref_id is None or r["ref_id"] == flt.ref_id)
        ]
        return _slice(sorted(rows, key=lambda r: r["seq"], reverse=True), page, page_size)

    def totals(self) -> Totals:
        return totals_from_rows(self.s.ledger, self.s.invoices.values(), self.s.payouts.values())


class InMemoryRepository:
    def __init__(self) -> None:
        self.state = _State()
        self._lock = threading.RLock()
        self.bootstrap_calls = 0
        self.up = True

    def ping(self) -> bool:
        return self.up

    def bootstrap(self) -> None:
        self.bootstrap_calls += 1

    def close(self) -> None:
        pass

    @contextmanager
    def transaction(self) -> Iterator[MemoryTx]:
        with self._lock:
            snapshot = copy.deepcopy(self.state)
            try:
                yield MemoryTx(self.state)
            except BaseException:
                self.state = snapshot  # rollback: nothing from the failed transaction persists
                raise


# ==================================================================================================================
# Peers
# ==================================================================================================================
def _err(status: int, code: str, message: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": code, "message": message}})


class _FakePeer:
    def __init__(self) -> None:
        self.mode = "ok"
        self.calls: list[dict[str, Any]] = []
        self.delay_s = 0.0
        self._lock = threading.Lock()

    def _failure(self, request: httpx.Request) -> httpx.Response | None:
        if self.mode == "down":
            raise httpx.ConnectError("connection refused", request=request)
        if self.mode == "timeout":
            raise httpx.ReadTimeout("timed out", request=request)
        if self.mode == "error500":
            return _err(500, "INTERNAL_ERROR", "boom")
        if self.mode == "garbage":
            return httpx.Response(200, text="<html>not json</html>")
        return None

    def _record(self, request: httpx.Request) -> dict[str, Any]:
        body = json.loads(request.content or b"{}")
        call = {"path": request.url.path, "body": body, "headers": dict(request.headers)}
        with self._lock:
            self.calls.append(call)
        return body


class FakePolicy(_FakePeer):
    """Policy (02 §2) `POST /internal/policies/{id}/activate`: idempotent; 404 unknown; 409 cancelled; 422 wrong
    invoice. Policies are registered by the tests (Policy creates them before calling Billing B)."""

    def __init__(self) -> None:
        super().__init__()
        self.policies: dict[str, dict[str, Any]] = {}

    def register(self, policy_id: str, owner_user_id: str, invoice_id: str, premium: int) -> None:
        now = to_iso(utc_now())
        self.policies[policy_id] = {
            "id": policy_id,
            "policy_number": f"POL-{policy_id[:8].upper()}",
            "owner_user_id": owner_user_id,
            "quote_id": str(uuid.uuid4()),
            "product_type": "AUTO",
            "status": "PENDING_PAYMENT",
            "coverage_amount_inr": 500_000,
            "deductible_inr": 10_000,
            "annual_premium_inr": premium,
            "currency": "INR",
            "risk_score": 33,
            "risk_tier": "LOW",
            "start_date": None,
            "end_date": None,
            "invoice_id": invoice_id,
            "cancelled_at": None,
            "cancel_reason": None,
            "created_at": now,
            "updated_at": now,
        }

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = self._record(request)
        if self.delay_s:
            time.sleep(self.delay_s)
        failure = self._failure(request)
        if failure is not None:
            return failure
        parts = request.url.path.strip("/").split("/")  # internal/policies/{id}/activate
        if len(parts) != 4 or parts[3] != "activate":
            return _err(404, "NOT_FOUND", "Route not found")
        with self._lock:
            policy = self.policies.get(parts[2])
            if policy is None:
                return _err(404, "NOT_FOUND", "Policy not found")
            if body.get("invoice_id") != policy["invoice_id"]:
                return _err(422, "VALIDATION_ERROR", "invoice_id does not match")
            if policy["status"] == "CANCELLED":
                return _err(409, "INVALID_STATE_TRANSITION", "Policy is cancelled")
            if policy["status"] == "PENDING_PAYMENT":
                start = date.fromisoformat(body["paid_at"][:10])
                policy.update(
                    status="ACTIVE",
                    start_date=start.isoformat(),
                    end_date=(start + timedelta(days=364)).isoformat(),
                    updated_at=to_iso(utc_now()),
                )
            return httpx.Response(200, json=dict(policy))


class FakeClaims(_FakePeer):
    """Claims (02 §4) `POST /internal/claims/{id}/mark-paid`: idempotent; 404 unknown; 409 not APPROVED/PAID;
    422 payout mismatch. Claims are registered by the tests (Claims creates the payout before approving)."""

    def __init__(self) -> None:
        super().__init__()
        self.claims: dict[str, dict[str, Any]] = {}

    def register(self, claim_id: str, policy_id: str, owner_user_id: str, payout_id: str, amount: int) -> None:
        now = to_iso(utc_now())
        self.claims[claim_id] = {
            "id": claim_id,
            "claim_number": f"CLM-{claim_id[:8].upper()}",
            "policy_id": policy_id,
            "owner_user_id": owner_user_id,
            "status": "APPROVED",
            "claim_type": "ACCIDENT",
            "incident_date": "2026-11-20",
            "description": "Rear-ended at a junction; bumper damaged.",
            "claimed_amount_inr": amount + 10_000,
            "approved_amount_inr": amount,
            "rejection_reason": None,
            "reviewer_user_id": "00000000-0000-4000-8000-000000000001",
            "payout_id": payout_id,
            "policy_snapshot": {"product_type": "AUTO", "coverage_amount_inr": 500_000, "deductible_inr": 10_000},
            "status_history": [
                {"status": s, "changed_at": now, "changed_by_user_id": None, "note": None}
                for s in ("SUBMITTED", "UNDER_REVIEW", "APPROVED")
            ],
            "created_at": now,
            "updated_at": now,
        }

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = self._record(request)
        failure = self._failure(request)
        if failure is not None:
            return failure
        parts = request.url.path.strip("/").split("/")  # internal/claims/{id}/mark-paid
        if len(parts) != 4 or parts[3] != "mark-paid":
            return _err(404, "NOT_FOUND", "Route not found")
        with self._lock:
            claim = self.claims.get(parts[2])
            if claim is None:
                return _err(404, "NOT_FOUND", "Claim not found")
            if claim["status"] not in ("APPROVED", "PAID"):
                return _err(409, "INVALID_STATE_TRANSITION", "Claim is not APPROVED")
            if body.get("payout_id") != claim["payout_id"]:
                return _err(422, "VALIDATION_ERROR", "payout_id does not match")
            if claim["status"] == "APPROVED":
                now = to_iso(utc_now())
                claim["status"] = "PAID"
                claim["updated_at"] = now
                claim["status_history"].append(
                    {"status": "PAID", "changed_at": now, "changed_by_user_id": None, "note": None}
                )
            return httpx.Response(200, json=copy.deepcopy(claim))


class FakeNotify(_FakePeer):
    """Notify (02 §6) `POST /internal/events` -> 201 EventAck. Records every delivered event."""

    REQUIRED = {"event_type", "actor_user_id", "actor_role", "entity_type", "entity_id", "summary", "data"}
    OPTIONAL = {"recipient_user_id", "notification"}

    def __init__(self) -> None:
        super().__init__()
        self.events: list[dict[str, Any]] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = self._record(request)
        failure = self._failure(request)
        if failure is not None:
            return failure
        keys = set(body)
        if not keys >= self.REQUIRED or keys - self.REQUIRED - self.OPTIONAL:
            return _err(422, "VALIDATION_ERROR", f"bad EventIn keys: {sorted(keys)}")
        with self._lock:
            self.events.append(body)
        has_note = body.get("recipient_user_id") is not None and body.get("notification") is not None
        return httpx.Response(
            201, json={"audit_event_id": str(uuid.uuid4()), "notification_id": str(uuid.uuid4()) if has_note else None}
        )

    def types(self) -> list[str]:
        return [e["event_type"] for e in self.events]


class FakePeers:
    def __init__(self) -> None:
        self.policy = FakePolicy()
        self.claims = FakeClaims()
        self.notify = FakeNotify()
        self.transport = httpx.MockTransport(self._route)

    def _route(self, request: httpx.Request) -> httpx.Response:
        host = f"{request.url.scheme}://{request.url.host}"
        peer = {POLICY_URL: self.policy, CLAIMS_URL: self.claims, NOTIFY_URL: self.notify}.get(host)
        if peer is None:
            raise httpx.ConnectError(f"no fake peer at {host}", request=request)
        return peer.handle(request)
