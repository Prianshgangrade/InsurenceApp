"""SEC-008: incident source AGENT_MESSAGE (02 §10, from the agents service, call Q) is accepted and never merged; a
security.sqlite3 created before it existed is migrated on bootstrap with its rows kept."""

import sqlite3
from pathlib import Path

from app.repo.store import SCHEMA, Store
from tests.conftest import ADMIN, Env


def test_SEC_008_agent_message_incidents_are_recorded_and_not_merged(env: Env):
    first = env.report(source="AGENT_MESSAGE")
    second = env.report(source="AGENT_MESSAGE")
    assert first["source"] == "AGENT_MESSAGE" and first["id"] != second["id"]
    listed = env.client.get("/security/incidents?source=AGENT_MESSAGE", headers=ADMIN).json()
    assert listed["total"] == 2
    assert [e["data"]["source"] for e in env.notify.events] == ["AGENT_MESSAGE", "AGENT_MESSAGE"]


def test_SEC_008_old_store_is_migrated(tmp_path: Path):
    path = tmp_path / "old.sqlite3"
    old = SCHEMA.replace(",'AGENT_MESSAGE'", "")
    with sqlite3.connect(path) as conn:
        conn.executescript(old)
        conn.execute(
            "INSERT INTO incidents VALUES ('i1','u1','ASSISTANT_QUESTION','[\"JAILBREAK_PHRASE\"]',NULL,NULL,NULL,"
            "'x','OPEN',NULL,'2026-12-01T00:00:00.000Z',NULL,NULL)"
        )
    store = Store(str(path))
    store.bootstrap()
    store.bootstrap()  # idempotent
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM incidents").fetchone()[0] == 1
        conn.execute(
            "INSERT INTO incidents VALUES ('i2','u1','AGENT_MESSAGE','[]',NULL,NULL,NULL,'y','OPEN',NULL,"
            "'2026-12-01T00:00:01.000Z',NULL,NULL)"
        )
        indexes = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}
    assert {"ix_incidents_user", "ix_incidents_status"} <= indexes
