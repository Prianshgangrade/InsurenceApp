"""SQLite store (03 §10). One short-lived connection per call keeps it thread-safe under FastAPI's threadpool and the
update loop's thread. Rows come back shaped as the contract's objects (02 §11). No PII is ever stored here."""

import json
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('self_service')),
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_conversations_user ON conversations (user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','agent')),
  text TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_messages_conversation ON messages (conversation_id, created_at);
CREATE TABLE IF NOT EXISTS updates (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NULL,
  number TEXT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  next_step TEXT NULL,
  summary TEXT NOT NULL,
  summary_writer TEXT NOT NULL CHECK (summary_writer IN ('foundry','template')),
  email TEXT NOT NULL CHECK (email IN ('SIMULATED','OFF')),
  read INTEGER NOT NULL DEFAULT 0,
  read_at TEXT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_updates_user ON updates (user_id, read, created_at DESC);
CREATE TABLE IF NOT EXISTS preferences (
  user_id TEXT PRIMARY KEY,
  email_updates INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  update_id TEXT NOT NULL UNIQUE,
  recipient_user_id TEXT NOT NULL,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  file TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_outbox_created ON outbox (created_at DESC);
CREATE TABLE IF NOT EXISTS fraud_reports (
  claim_id TEXT PRIMARY KEY,
  claim_number TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  product_type TEXT NOT NULL,
  claim_status TEXT NOT NULL,
  claimed_amount_inr INTEGER NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  level TEXT NOT NULL CHECK (level IN ('LOW','MEDIUM','HIGH')),
  signals_json TEXT NOT NULL,
  explanation TEXT NOT NULL,
  explainer TEXT NOT NULL CHECK (explainer IN ('foundry','template')),
  assessment_state TEXT NOT NULL CHECK (assessment_state IN ('NONE','RUNNING','READY','FAILED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_fraud_reports_rank ON fraud_reports (score DESC, updated_at DESC);
CREATE TABLE IF NOT EXISTS copilot_decisions (
  claim_id TEXT PRIMARY KEY,
  claim_number TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  product_type TEXT NOT NULL,
  claimed_amount_inr INTEGER NOT NULL,
  limit_inr INTEGER NOT NULL,
  approved_amount_inr INTEGER NULL,
  decision TEXT NOT NULL CHECK (decision IN ('AUTO_APPROVED','LEFT_FOR_ADMIN')),
  reasons_json TEXT NOT NULL,
  fraud_score INTEGER NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_copilot_decisions_created ON copilot_decisions (created_at DESC);
CREATE TABLE IF NOT EXISTS loop_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
"""

_UPDATE_COLS = (
    "id, user_id, kind, entity_type, entity_id, number, title, message, next_step, summary, summary_writer, "
    "read, read_at, email, created_at"
)


def _update(row: sqlite3.Row) -> dict[str, Any]:
    out = {k: row[k] for k in row.keys()}  # noqa: SIM118 - sqlite3.Row
    out["read"] = bool(out["read"])
    return out


def _message(row: sqlite3.Row) -> dict[str, Any]:
    meta = json.loads(row["meta_json"])
    return {
        "id": row["id"],
        "role": row["role"],
        "text": row["text"],
        "references": meta.get("references", []),
        "citations": meta.get("citations", []),
        "created_at": row["created_at"],
    }


def _outbox(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "update_id": row["update_id"],
        "recipient_user_id": row["recipient_user_id"],
        "to": row["to_address"],
        "subject": row["subject"],
        "body": row["body"],
        "file": row["file"],
        "created_at": row["created_at"],
    }


class Store:
    def __init__(self, path: str):
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=10, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return conn

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def bootstrap(self) -> None:
        with closing(self._connect()) as conn:
            conn.executescript(SCHEMA)

    def ping(self) -> bool:
        try:
            with closing(self._connect()) as conn:
                conn.execute("SELECT 1 FROM updates LIMIT 1").fetchall()
            return True
        except sqlite3.Error:
            return False

    # ---- conversations -------------------------------------------------------------------------------------------
    def get_conversation(self, conversation_id: str, user_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM conversations WHERE id = ? AND user_id = ?", (conversation_id, user_id)
            ).fetchone()
        return dict(row) if row else None

    def history(self, conversation_id: str, limit: int) -> list[dict[str, str]]:
        """The last `limit` messages, oldest first: [{role, text}]."""
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT role, text FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC "
                "LIMIT ?",
                (conversation_id, limit),
            ).fetchall()
        return [{"role": r["role"], "text": r["text"]} for r in reversed(rows)]

    def save_turn(
        self,
        conversation: dict[str, Any],
        create: bool,
        user_msg: dict[str, Any],
        agent_msg: dict[str, Any],
        now: str,
    ) -> None:
        with self._tx() as conn:
            if create:
                conn.execute(
                    "INSERT INTO conversations (id, user_id, agent, title, created_at, updated_at) "
                    "VALUES (?,?,?,?,?,?)",
                    (conversation["id"], conversation["user_id"], "self_service", conversation["title"], now, now),
                )
            else:
                conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conversation["id"]))
            for m in (user_msg, agent_msg):
                conn.execute(
                    "INSERT INTO messages (id, conversation_id, role, text, meta_json, created_at) "
                    "VALUES (?,?,?,?,?,?)",
                    (m["id"], conversation["id"], m["role"], m["text"], json.dumps(m["meta"]), now),
                )

    def list_conversations(self, user_id: str, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        with closing(self._connect()) as conn:
            total = conn.execute("SELECT COUNT(*) FROM conversations WHERE user_id = ?", (user_id,)).fetchone()[0]
            rows = conn.execute(
                "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count "
                "FROM conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.id DESC LIMIT ? OFFSET ?",
                (user_id, page_size, (page - 1) * page_size),
            ).fetchall()
        items = [{k: r[k] for k in ("id", "agent", "title", "message_count", "created_at", "updated_at")} for r in rows]
        return items, int(total)

    def conversation_messages(self, conversation_id: str) -> list[dict[str, Any]]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid", (conversation_id,)
            ).fetchall()
        return [_message(r) for r in rows]

    # ---- updates -------------------------------------------------------------------------------------------------
    def update_exists(self, dedup_key: str) -> bool:
        with closing(self._connect()) as conn:
            return conn.execute("SELECT 1 FROM updates WHERE dedup_key = ?", (dedup_key,)).fetchone() is not None

    def insert_update(self, row: dict[str, Any], outbox: dict[str, Any] | None) -> bool:
        """False (nothing written) when the dedup_key exists: exactly once, also across restarts."""
        with self._tx() as conn:
            cur = conn.execute(
                "INSERT OR IGNORE INTO updates (id, user_id, kind, dedup_key, entity_type, entity_id, number, title, "
                "message, next_step, summary, summary_writer, email, read, read_at, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,?)",
                (
                    row["id"], row["user_id"], row["kind"], row["dedup_key"], row["entity_type"], row["entity_id"],
                    row["number"], row["title"], row["message"], row["next_step"], row["summary"],
                    row["summary_writer"], row["email"], row["created_at"],
                ),
            )  # fmt: skip
            if cur.rowcount == 0:
                return False
            if outbox is not None:
                conn.execute(
                    "INSERT INTO outbox (id, update_id, recipient_user_id, to_address, subject, body, file, created_at)"
                    " VALUES (?,?,?,?,?,?,?,?)",
                    (
                        outbox["id"], outbox["update_id"], outbox["recipient_user_id"], outbox["to"],
                        outbox["subject"], outbox["body"], outbox["file"], outbox["created_at"],
                    ),
                )  # fmt: skip
        return True

    def list_updates(
        self, user_id: str, unread: bool | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int, int]:
        where, args = "user_id = ?", [user_id]
        if unread is not None:
            where += " AND read = ?"
            args.append(0 if unread else 1)
        with closing(self._connect()) as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM updates WHERE {where}", args).fetchone()[0]
            unread_count = conn.execute(
                "SELECT COUNT(*) FROM updates WHERE user_id = ? AND read = 0", (user_id,)
            ).fetchone()[0]
            rows = conn.execute(
                f"SELECT {_UPDATE_COLS} FROM updates WHERE {where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                [*args, page_size, (page - 1) * page_size],
            ).fetchall()
        return [_update(r) for r in rows], int(total), int(unread_count)

    def mark_update_read(self, user_id: str, update_id: str, now: str) -> dict[str, Any] | None:
        with self._tx() as conn:
            conn.execute(
                "UPDATE updates SET read = 1, read_at = ? WHERE id = ? AND user_id = ? AND read = 0",
                (now, update_id, user_id),
            )
            row = conn.execute(
                f"SELECT {_UPDATE_COLS} FROM updates WHERE id = ? AND user_id = ?", (update_id, user_id)
            ).fetchone()
        return _update(row) if row else None

    def mark_all_read(self, user_id: str, now: str) -> int:
        with self._tx() as conn:
            cur = conn.execute(
                "UPDATE updates SET read = 1, read_at = ? WHERE user_id = ? AND read = 0", (now, user_id)
            )
        return int(cur.rowcount)

    # ---- preferences ---------------------------------------------------------------------------------------------
    def get_preferences(self, user_id: str) -> dict[str, Any]:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT * FROM preferences WHERE user_id = ?", (user_id,)).fetchone()
        if row is None:
            return {"email_updates": True, "updated_at": None}
        return {"email_updates": bool(row["email_updates"]), "updated_at": row["updated_at"]}

    def set_preferences(self, user_id: str, email_updates: bool, now: str) -> dict[str, Any]:
        with self._tx() as conn:
            conn.execute(
                "INSERT INTO preferences (user_id, email_updates, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(user_id) DO UPDATE SET email_updates = excluded.email_updates, "
                "updated_at = excluded.updated_at",
                (user_id, 1 if email_updates else 0, now),
            )
        return {"email_updates": email_updates, "updated_at": now}

    # ---- outbox --------------------------------------------------------------------------------------------------
    def list_outbox(self, recipient: str | None, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        where, args = ("recipient_user_id = ?", [recipient]) if recipient else ("1 = 1", [])
        with closing(self._connect()) as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM outbox WHERE {where}", args).fetchone()[0]
            rows = conn.execute(
                f"SELECT * FROM outbox WHERE {where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                [*args, page_size, (page - 1) * page_size],
            ).fetchall()
        return [_outbox(r) for r in rows], int(total)

    # ---- loop state ----------------------------------------------------------------------------------------------
    def get_state(self, key: str) -> str | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT value FROM loop_state WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else None

    def set_state(self, key: str, value: str, now: str) -> None:
        with self._tx() as conn:
            conn.execute(
                "INSERT INTO loop_state (key, value, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (key, value, now),
            )

    # ---- fraud reports (04 §10.10) -------------------------------------------------------------------------------
    @staticmethod
    def _report(row: sqlite3.Row) -> dict[str, Any]:
        out = {k: row[k] for k in row.keys()}  # noqa: SIM118 - sqlite3.Row
        out["signals"] = json.loads(out.pop("signals_json"))
        return out

    def upsert_report(self, r: dict[str, Any]) -> dict[str, Any]:
        with self._tx() as con:
            old = con.execute("SELECT created_at FROM fraud_reports WHERE claim_id = ?", (r["claim_id"],)).fetchone()
            created = old["created_at"] if old else r["updated_at"]
            con.execute(
                "INSERT OR REPLACE INTO fraud_reports (claim_id, claim_number, owner_user_id, policy_id, product_type, "
                "claim_status, claimed_amount_inr, score, level, signals_json, explanation, explainer, "
                "assessment_state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (r["claim_id"], r["claim_number"], r["owner_user_id"], r["policy_id"], r["product_type"],
                 r["claim_status"], r["claimed_amount_inr"], r["score"], r["level"], json.dumps(r["signals"]),
                 r["explanation"], r["explainer"], r["assessment_state"], created, r["updated_at"]),
            )  # fmt: skip
        return {**r, "created_at": created}

    def get_report(self, claim_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as con:
            row = con.execute("SELECT * FROM fraud_reports WHERE claim_id = ?", (claim_id,)).fetchone()
        return self._report(row) if row else None

    def set_report_status(self, claim_id: str, status: str) -> None:
        with self._tx() as con:
            con.execute("UPDATE fraud_reports SET claim_status = ? WHERE claim_id = ?", (status, claim_id))

    def list_reports(self, level: str | None, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        where, args = ("WHERE level = ?", [level]) if level else ("", [])
        with closing(self._connect()) as con:
            total = con.execute(f"SELECT COUNT(*) FROM fraud_reports {where}", args).fetchone()[0]
            rows = con.execute(
                f"SELECT * FROM fraud_reports {where} ORDER BY score DESC, updated_at DESC LIMIT ? OFFSET ?",
                [*args, page_size, (page - 1) * page_size],
            ).fetchall()
        return [self._report(r) for r in rows], total

    # ---- copilot decisions (04 §10.11) ---------------------------------------------------------------------------
    @staticmethod
    def _decision(row: sqlite3.Row) -> dict[str, Any]:
        out = {k: row[k] for k in row.keys()}  # noqa: SIM118 - sqlite3.Row
        out["reasons"] = json.loads(out.pop("reasons_json"))
        return out

    def insert_decision(self, d: dict[str, Any]) -> bool:
        """Final and once per claim: a second decision for the same claim is ignored (False)."""
        with self._tx() as con:
            cur = con.execute(
                "INSERT OR IGNORE INTO copilot_decisions (claim_id, claim_number, owner_user_id, product_type, "
                "claimed_amount_inr, limit_inr, approved_amount_inr, decision, reasons_json, fraud_score, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (d["claim_id"], d["claim_number"], d["owner_user_id"], d["product_type"], d["claimed_amount_inr"],
                 d["limit_inr"], d["approved_amount_inr"], d["decision"], json.dumps(d["reasons"]), d["fraud_score"],
                 d["created_at"]),
            )  # fmt: skip
            return cur.rowcount == 1

    def get_decision(self, claim_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as con:
            row = con.execute("SELECT * FROM copilot_decisions WHERE claim_id = ?", (claim_id,)).fetchone()
        return self._decision(row) if row else None

    def list_decisions(self, decision: str | None, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        where, args = ("WHERE decision = ?", [decision]) if decision else ("", [])
        with closing(self._connect()) as con:
            total = con.execute(f"SELECT COUNT(*) FROM copilot_decisions {where}", args).fetchone()[0]
            rows = con.execute(
                f"SELECT * FROM copilot_decisions {where} ORDER BY created_at DESC, claim_id LIMIT ? OFFSET ?",
                [*args, page_size, (page - 1) * page_size],
            ).fetchall()
        return [self._decision(r) for r in rows], total
