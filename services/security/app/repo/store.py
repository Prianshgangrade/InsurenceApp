"""SQLite store (03 §9). One short-lived connection per call keeps it thread-safe under FastAPI's threadpool. Rows come
back already shaped as the contract's objects (02 §10). Writes that read-then-write run in one IMMEDIATE transaction."""

import json
import sqlite3
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import Any

from app.domain.standing import dedupe_key, next_status

SCHEMA = """
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ASSISTANT_QUESTION','CLAIM_DESCRIPTION','CLAIM_DOCUMENT','AGENT_MESSAGE')),
  patterns_json TEXT NOT NULL,
  claim_id TEXT NULL,
  submission_id TEXT NULL,
  requirement_code TEXT NULL,
  snippet TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','DISMISSED')),
  request_id TEXT NULL,
  created_at TEXT NOT NULL,
  reviewed_by_user_id TEXT NULL,
  reviewed_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS ix_incidents_user ON incidents (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_incidents_status ON incidents (status, created_at DESC);
CREATE TABLE IF NOT EXISTS standings (
  user_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','BANNED')),
  banned_at TEXT NULL,
  banned_by_user_id TEXT NULL,
  ban_reason TEXT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ban_actions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('BAN','UNBAN')),
  reason TEXT NULL,
  actor_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ban_actions_user ON ban_actions (user_id, created_at DESC);
"""


def _migrate_sources(conn: sqlite3.Connection) -> None:
    """03 §9: a file created before AGENT_MESSAGE existed has the narrower CHECK; rebuild the table, rows kept."""
    row = conn.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'incidents'").fetchone()
    if row is None or "AGENT_MESSAGE" in row[0]:
        return
    create = SCHEMA.split("CREATE INDEX", 1)[0].replace("IF NOT EXISTS incidents", "incidents_new")
    conn.executescript(
        "BEGIN;" + create + "INSERT INTO incidents_new SELECT * FROM incidents;"
        "DROP TABLE incidents;"
        "ALTER TABLE incidents_new RENAME TO incidents;"
        "CREATE INDEX IF NOT EXISTS ix_incidents_user ON incidents (user_id, created_at DESC);"
        "CREATE INDEX IF NOT EXISTS ix_incidents_status ON incidents (status, created_at DESC);"
        "COMMIT;"
    )


_STANDING_SELECT = """
SELECT s.user_id, s.status, s.banned_at, s.banned_by_user_id, s.ban_reason, s.updated_at,
  (SELECT COUNT(*) FROM incidents i WHERE i.user_id = s.user_id) AS incident_count,
  (SELECT COUNT(*) FROM incidents i WHERE i.user_id = s.user_id AND i.status = 'OPEN') AS open_incident_count,
  (SELECT MAX(i.created_at) FROM incidents i WHERE i.user_id = s.user_id) AS last_incident_at
FROM standings s
"""


def _incident(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "user_id": row["user_id"],
        "source": row["source"],
        "patterns": json.loads(row["patterns_json"]),
        "claim_id": row["claim_id"],
        "submission_id": row["submission_id"],
        "requirement_code": row["requirement_code"],
        "snippet": row["snippet"],
        "status": row["status"],
        "request_id": row["request_id"],
        "created_at": row["created_at"],
        "reviewed_by_user_id": row["reviewed_by_user_id"],
        "reviewed_at": row["reviewed_at"],
    }


def _standing(row: sqlite3.Row) -> dict[str, Any]:
    banned = row["status"] == "BANNED"
    return {
        "user_id": row["user_id"],
        "status": row["status"],
        "incident_count": row["incident_count"],
        "open_incident_count": row["open_incident_count"],
        "last_incident_at": row["last_incident_at"],
        "banned_at": row["banned_at"] if banned else None,
        "banned_by_user_id": row["banned_by_user_id"] if banned else None,
        "ban_reason": row["ban_reason"] if banned else None,
        "updated_at": row["updated_at"],
    }


def _action(row: sqlite3.Row) -> dict[str, Any]:
    return {key: row[key] for key in ("id", "user_id", "action", "reason", "actor_user_id", "created_at")}


class Store:
    def __init__(self, path: str):
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=5)
        conn.row_factory = sqlite3.Row
        return conn

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        """One write transaction that takes the write lock first (read-then-write is then race free)."""
        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.rollback()
                raise
            conn.commit()

    def bootstrap(self) -> None:
        with closing(self._connect()) as conn:
            conn.executescript(SCHEMA)
            _migrate_sources(conn)

    def ping(self) -> bool:
        try:
            with closing(self._connect()) as conn:
                conn.execute("SELECT 1 FROM incidents LIMIT 1").fetchall()
            return True
        except sqlite3.Error:
            return False

    # ---- incidents
    def record_incident(self, data: dict[str, Any], request_id: str, now: str) -> tuple[dict[str, Any], bool]:
        """Store one incident (and the user's standing on the first one). Returns (incident, created); a repeat of a
        CLAIM_* incident returns the stored row and changes nothing."""
        key = dedupe_key(
            data["user_id"], data["source"], data["claim_id"], data["submission_id"], data["requirement_code"]
        )
        with self._tx() as conn:
            if key is not None:
                found = conn.execute(
                    "SELECT * FROM incidents WHERE user_id IS ? AND source IS ? AND claim_id IS ?"
                    " AND submission_id IS ? AND requirement_code IS ? LIMIT 1",
                    key,
                ).fetchone()
                if found:
                    return _incident(found), False
            incident_id = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO incidents (id, user_id, source, patterns_json, claim_id, submission_id, requirement_code,"
                " snippet, status, request_id, created_at) VALUES (?,?,?,?,?,?,?,?,'OPEN',?,?)",
                (
                    incident_id,
                    data["user_id"],
                    data["source"],
                    json.dumps(data["patterns"]),
                    data["claim_id"],
                    data["submission_id"],
                    data["requirement_code"],
                    data["snippet"],
                    request_id,
                    now,
                ),
            )
            conn.execute(
                "INSERT OR IGNORE INTO standings (user_id, status, updated_at) VALUES (?, 'ACTIVE', ?)",
                (data["user_id"], now),
            )
            row = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
        return _incident(row), True

    def list_incidents(
        self, status: str | None, user_id: str | None, source: str | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int]:
        where, args = [], []
        for column, value in (("status", status), ("user_id", user_id), ("source", source)):
            if value is not None:
                where.append(f"{column} = ?")
                args.append(value)
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        with closing(self._connect()) as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM incidents {clause}", args).fetchone()[0]
            rows = conn.execute(
                f"SELECT * FROM incidents {clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                [*args, page_size, (page - 1) * page_size],
            ).fetchall()
        return [_incident(r) for r in rows], total

    def dismiss_incident(self, incident_id: str, admin_id: str, now: str) -> dict[str, Any] | None:
        """Mark one incident a false alarm. Idempotent: a repeat keeps the first reviewer. None = no such incident."""
        with self._tx() as conn:
            conn.execute(
                "UPDATE incidents SET status = 'DISMISSED', reviewed_by_user_id = ?, reviewed_at = ?"
                " WHERE id = ? AND status = 'OPEN'",
                (admin_id, now, incident_id),
            )
            row = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
        return _incident(row) if row else None

    # ---- standings
    def get_standing(self, user_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute(f"{_STANDING_SELECT} WHERE s.user_id = ?", (user_id,)).fetchone()
        return _standing(row) if row else None

    def standing_status(self, user_id: str) -> str:
        """What the gateway asks (call M): ACTIVE for a user with no record."""
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT status FROM standings WHERE user_id = ?", (user_id,)).fetchone()
        return row["status"] if row else "ACTIVE"

    def all_standings(self, status: str | None) -> list[dict[str, Any]]:
        sql = _STANDING_SELECT + (" WHERE s.status = ?" if status else "")
        with closing(self._connect()) as conn:
            rows = conn.execute(sql, [status] if status else []).fetchall()
        return [_standing(r) for r in rows]

    def list_actions(self, user_id: str) -> list[dict[str, Any]]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM ban_actions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC", (user_id,)
            ).fetchall()
        return [_action(r) for r in rows]

    def change_standing(
        self, user_id: str, action: str, actor_id: str, reason: str | None, now: str
    ) -> tuple[str, dict[str, Any] | None]:
        """BAN or UNBAN in one transaction. Returns (outcome, standing): "OK", "NOT_FOUND" (no incident was ever
        recorded for the user) or "INVALID" (already banned / not banned)."""
        with self._tx() as conn:
            row = conn.execute("SELECT status FROM standings WHERE user_id = ?", (user_id,)).fetchone()
            if row is None:
                return "NOT_FOUND", None
            if next_status(row["status"], action) is None:
                return "INVALID", None
            if action == "BAN":
                conn.execute(
                    "UPDATE standings SET status = 'BANNED', banned_at = ?, banned_by_user_id = ?, ban_reason = ?,"
                    " updated_at = ? WHERE user_id = ?",
                    (now, actor_id, reason, now, user_id),
                )
            else:
                conn.execute(
                    "UPDATE standings SET status = 'ACTIVE', banned_at = NULL, banned_by_user_id = NULL,"
                    " ban_reason = NULL, updated_at = ? WHERE user_id = ?",
                    (now, user_id),
                )
            conn.execute(
                "INSERT INTO ban_actions (id, user_id, action, reason, actor_user_id, created_at) VALUES (?,?,?,?,?,?)",
                (str(uuid.uuid4()), user_id, action, reason, actor_id, now),
            )
            standing = conn.execute(f"{_STANDING_SELECT} WHERE s.user_id = ?", (user_id,)).fetchone()
        return "OK", _standing(standing)
