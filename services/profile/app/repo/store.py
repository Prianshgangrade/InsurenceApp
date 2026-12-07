"""SQLite store (03 §8). One short-lived connection per call keeps it thread-safe under FastAPI's threadpool. No PII
column exists: everything sensitive is inside `data_enc`; the *_idx columns are keyed hashes."""

import sqlite3
from contextlib import closing
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY,
  data_enc TEXT NOT NULL,
  email_idx TEXT NOT NULL,
  phone_idx TEXT NOT NULL,
  pan_idx TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_profiles_email ON profiles (email_idx);
CREATE INDEX IF NOT EXISTS ix_profiles_phone ON profiles (phone_idx);
CREATE INDEX IF NOT EXISTS ix_profiles_pan ON profiles (pan_idx);
"""
INDEX_COLUMNS = {"email": "email_idx", "phone": "phone_idx", "pan": "pan_idx"}


class Store:
    def __init__(self, path: str):
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=5)
        conn.row_factory = sqlite3.Row
        return conn

    def bootstrap(self) -> None:
        with closing(self._connect()) as conn:
            conn.executescript(SCHEMA)

    def ping(self) -> bool:
        try:
            with closing(self._connect()) as conn:
                conn.execute("SELECT 1 FROM profiles LIMIT 1").fetchall()
            return True
        except sqlite3.Error:
            return False

    def get(self, user_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT * FROM profiles WHERE user_id = ?", (user_id,)).fetchone()
        return dict(row) if row else None

    def upsert(
        self, user_id: str, data_enc: str, email_idx: str, phone_idx: str, pan_idx: str | None, now: str
    ) -> bool:
        """Insert or replace the user's profile in one transaction. Returns True when it was created."""
        with closing(self._connect()) as conn, conn:
            existing = conn.execute("SELECT 1 FROM profiles WHERE user_id = ?", (user_id,)).fetchone()
            if existing:
                conn.execute(
                    "UPDATE profiles SET data_enc = ?, email_idx = ?, phone_idx = ?, pan_idx = ?, updated_at = ?"
                    " WHERE user_id = ?",
                    (data_enc, email_idx, phone_idx, pan_idx, now, user_id),
                )
            else:
                conn.execute(
                    "INSERT INTO profiles (user_id, data_enc, email_idx, phone_idx, pan_idx, created_at, updated_at)"
                    " VALUES (?,?,?,?,?,?,?)",
                    (user_id, data_enc, email_idx, phone_idx, pan_idx, now, now),
                )
        return not existing

    def find_by_index(self, kind: str, index_value: str) -> dict[str, Any] | None:
        """Most recently updated profile whose blind index matches (kind: email | phone | pan)."""
        column = INDEX_COLUMNS[kind]
        with closing(self._connect()) as conn:
            row = conn.execute(
                f"SELECT * FROM profiles WHERE {column} = ? ORDER BY updated_at DESC, user_id LIMIT 1",
                (index_value,),
            ).fetchone()
        return dict(row) if row else None
