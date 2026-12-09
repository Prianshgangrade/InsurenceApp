"""The update loop (04 §10.5): Notify's feed (call N) and the reminder routes (R, S) become client updates, each with a
summary (model-written, fact-guarded, or the fixed text) and a simulated email (04 §10.6). Runs on a thread every
AGENTS_POLL_SECONDS; `tick()` is also what the tests drive. A peer failure skips that step until the next tick."""

import logging
import threading
import uuid
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from app.agent import Agent
from app.clients.peers import OnBehalfOf, PeerError, Peers
from app.domain import updates as U
from app.domain.facts import ToolResult
from app.domain.timeutil import to_iso
from app.tools import Toolbox

log = logging.getLogger("agents")
FEED_PAGE = 200
CURSOR_KEY = "feed_cursor"


class UpdateLoop:
    def __init__(
        self,
        store: Any,
        peers: Peers,
        notify: Any,
        agent: Agent,
        mail_dir: str,
        clock: Callable[[], datetime],
        admin_pass: Callable[[], Any] | None = None,
    ):
        self.store = store
        self.peers = peers
        self.notify = notify
        self.agent = agent
        self.mail_dir = Path(mail_dir)
        self.clock = clock
        self.admin_pass = admin_pass  # fraud watch + copilot (04 §10.10-10.11), after the updates of each tick
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    # ---- the thread ----------------------------------------------------------------------------------------------
    def start(self, every_seconds: int) -> None:
        if every_seconds <= 0:
            return

        def run() -> None:
            while not self._stop.wait(every_seconds):
                try:
                    self.tick()
                except Exception:  # a bad tick never kills the loop
                    log.exception("update loop tick failed")
                if self.admin_pass is not None:
                    try:
                        self.admin_pass()
                    except Exception:
                        log.exception("admin pass failed")

        self._thread = threading.Thread(target=run, name="agents-update-loop", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)

    # ---- one tick ------------------------------------------------------------------------------------------------
    def tick(self) -> dict[str, int]:
        with self._lock:
            rid = f"agents-loop-{uuid.uuid4()}"
            stats = {"created": 0, "skipped": 0}
            for candidate in self._feed(rid):
                self._apply(candidate, rid, stats)
            for candidate in self._reminders(rid):
                self._apply(candidate, rid, stats)
            return stats

    def _feed(self, rid: str) -> list[U.Candidate]:
        cursor = self.store.get_state(CURSOR_KEY)
        first_run = cursor is None
        out: list[U.Candidate] = []
        while True:
            try:
                page = self.peers.notification_feed(cursor, FEED_PAGE, rid)
            except PeerError:
                break  # the cursor does not move; the next tick retries
            items = page.get("items") or []
            if not items:
                if first_run and cursor is None:
                    self.store.set_state(CURSOR_KEY, "", to_iso(self.clock()))  # an empty feed: start from the top
                break
            if not first_run:
                out.extend(c for c in (U.from_feed(i) for i in items) if c is not None)
            cursor = page.get("next_cursor") or cursor
            self.store.set_state(CURSOR_KEY, cursor or "", to_iso(self.clock()))
            if len(items) < FEED_PAGE:
                break
        return out

    def _reminders(self, rid: str) -> list[U.Candidate]:
        today = self.clock().date()
        out: list[U.Candidate] = []
        try:
            due = self.peers.invoices_due_soon((today + timedelta(days=U.INVOICE_DAYS)).isoformat(), rid)
            out.extend(U.invoice_reminder(i) for i in due.get("items") or [])
        except PeerError:
            pass
        try:
            ending = self.peers.policies_expiring((today + timedelta(days=U.POLICY_DAYS_30)).isoformat(), rid)
            out.extend(c for c in (U.policy_reminder(i, today) for i in ending.get("items") or []) if c is not None)
        except PeerError:
            pass
        return out

    # ---- one update ----------------------------------------------------------------------------------------------
    def _record(self, c: U.Candidate, rid: str) -> ToolResult | None:
        """The record the update is about, read on behalf of its recipient (01 §3 exception)."""
        toolbox = Toolbox(self.peers, OnBehalfOf(c.user_id, "CLIENT", rid))
        if c.entity_type == "CLAIM" and c.entity_id:
            return toolbox.run("get_claim", {"number": c.number, "id": c.entity_id})
        if c.entity_type == "POLICY" and c.entity_id:
            return toolbox.run("get_policy", {"number": c.number, "id": c.entity_id})
        if c.kind == "INVOICE_DUE_SOON":
            return toolbox.run("list_my_invoices", {"status": "OPEN", "number": c.number})
        if c.kind == "PAYMENT_FAILED":
            return toolbox.run("list_my_invoices", {"status": "OPEN"})
        return None

    def _apply(self, c: U.Candidate, rid: str, stats: dict[str, int]) -> None:
        if self.store.update_exists(c.dedup_key):
            stats["skipped"] += 1
            return
        title, message, next_step = U.texts(c)
        update: dict[str, Any] = {
            "id": str(uuid.uuid4()),
            "user_id": c.user_id,
            "kind": c.kind,
            "dedup_key": c.dedup_key,
            "entity_type": c.entity_type,
            "entity_id": c.entity_id,
            "number": c.number,
            "title": title,
            "message": message,
            "next_step": next_step,
        }
        record = self._record(c, rid) if self.agent.foundry is not None else None  # only the model needs it
        summary, writer, guard = self.agent.write_summary(update, record, rid)
        now = self.clock()
        update.update(summary=summary, summary_writer=writer, created_at=to_iso(now))
        email_on = self.store.get_preferences(c.user_id)["email_updates"]
        update["email"] = "SIMULATED" if email_on else "OFF"
        outbox = None
        if email_on:
            outbox_id = str(uuid.uuid4())
            body = U.email_body(summary)
            outbox = {
                "id": outbox_id,
                "update_id": update["id"],
                "recipient_user_id": c.user_id,
                "to": U.recipient_address(c.user_id),
                "subject": title,
                "body": body,
                "file": f"{outbox_id}.eml",
                "created_at": update["created_at"],
            }
        if not self.store.insert_update(update, outbox):
            stats["skipped"] += 1
            return
        stats["created"] += 1
        if outbox is not None:
            self._write_eml(outbox, now)
            self.notify.emit(
                {
                    "event_type": "AGENT_UPDATE_EMAILED",
                    "actor_user_id": None,
                    "actor_role": "SYSTEM",
                    "entity_type": c.entity_type,
                    "entity_id": c.entity_id,
                    "summary": "A client update was emailed (simulated)",
                    "data": {
                        "update_id": update["id"],
                        "kind": c.kind,
                        "recipient_user_id": c.user_id,
                        "summary_writer": writer,
                        "guard": guard,
                    },
                    "recipient_user_id": None,
                    "notification": None,
                },
                rid,
            )

    def _write_eml(self, outbox: dict[str, Any], now: datetime) -> None:
        try:
            self.mail_dir.mkdir(parents=True, exist_ok=True)
            data = U.eml(outbox["id"], outbox["recipient_user_id"], outbox["subject"], outbox["body"], now)
            (self.mail_dir / outbox["file"]).write_bytes(data)
        except OSError as exc:  # the outbox row is the record; a missing file is logged, never fatal
            log.warning("simulated email file not written: %s", type(exc).__name__)
