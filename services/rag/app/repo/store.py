"""SQLite store (03 §7): documents + chunks. One short-lived connection per call keeps it thread-safe under FastAPI's
threadpool. The dense vector and BM25 tokens live on each chunk row, so both indexes always cover the same chunks.
"""

import json
import sqlite3
from contextlib import closing
from typing import Any

from app.domain.ingest import DocumentTags
from app.domain.models import Scope, StoredChunk
from app.domain.scope import where_clause

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('POLICY_CLAUSE','CLAIM_NARRATIVE','CLAIM_SOP')),
  title TEXT NOT NULL,
  policy_plan_id TEXT NULL CHECK (policy_plan_id IN ('AUTO','HEALTH','HOME')),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_date TEXT NOT NULL,
  visibility_role TEXT NOT NULL CHECK (visibility_role IN ('PUBLIC','OWNER','ADMIN')),
  owner_user_id TEXT NULL,
  blob_name TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (doc_id, version)
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  doc_id TEXT NOT NULL, doc_type TEXT NOT NULL, title TEXT NOT NULL,
  policy_plan_id TEXT NULL, version INTEGER NOT NULL, effective_date TEXT NOT NULL,
  visibility_role TEXT NOT NULL, owner_user_id TEXT NULL,
  section TEXT NOT NULL, ord INTEGER NOT NULL, text TEXT NOT NULL,
  tokens TEXT NOT NULL, vector TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_chunks_scope ON chunks (visibility_role, owner_user_id, policy_plan_id);
CREATE INDEX IF NOT EXISTS ix_chunks_doc ON chunks (doc_id, version);
CREATE TABLE IF NOT EXISTS claim_submissions (
  id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, policy_id TEXT NOT NULL,
  claim_type TEXT NOT NULL CHECK (claim_type IN ('ACCIDENT','THEFT','DAMAGE','MEDICAL','OTHER')),
  incident_date TEXT NOT NULL,
  product_type TEXT NOT NULL CHECK (product_type IN ('AUTO','HEALTH','HOME')),
  policy_start_date TEXT NOT NULL, policy_end_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','USED')),
  claim_id TEXT NULL,
  checklist_status TEXT NOT NULL CHECK (checklist_status IN ('READY','NO_REQUIREMENTS','NO_WORDING')),
  wording_json TEXT NULL, requirements_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_submissions_owner ON claim_submissions (owner_user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS claim_documents (
  submission_id TEXT NOT NULL REFERENCES claim_submissions(id),
  requirement_code TEXT NOT NULL, filename TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, blob_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACCEPTED','NEEDS_ATTENTION')),
  analysis_json TEXT NOT NULL, excerpt TEXT NOT NULL, uploaded_at TEXT NOT NULL,
  PRIMARY KEY (submission_id, requirement_code)
);
CREATE TABLE IF NOT EXISTS claim_checklists (
  product_type TEXT NOT NULL, claim_type TEXT NOT NULL, signature TEXT NOT NULL,
  items_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (product_type, claim_type, signature)
);
CREATE TABLE IF NOT EXISTS claim_assessments (
  claim_id TEXT PRIMARY KEY, submission_id TEXT NULL, owner_user_id TEXT NOT NULL, policy_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RUNNING','READY','FAILED')),
  request_json TEXT NOT NULL, result_json TEXT NULL, error TEXT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
"""
_DOC_COLUMNS = (
    "id, doc_id, doc_type, title, policy_plan_id, version, effective_date, visibility_role, owner_user_id, "
    "blob_name, created_at"
)


class Store:
    def __init__(self, path: str):
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=5)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def bootstrap(self) -> None:
        with closing(self._connect()) as conn:
            conn.executescript(SCHEMA)

    def ping(self) -> bool:
        try:
            with closing(self._connect()) as conn:
                conn.execute("SELECT 1 FROM documents LIMIT 1").fetchall()
            return True
        except sqlite3.Error:
            return False

    # ---- write path -----------------------------------------------------------------------------------------
    def max_version(self, doc_id: str) -> int | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT MAX(version) AS v FROM documents WHERE doc_id = ?", (doc_id,)).fetchone()
        return row["v"]

    def add_document(self, tags: DocumentTags, created_at: str, chunks: list[StoredChunk]) -> dict[str, Any]:
        with closing(self._connect()) as conn, conn:  # `with conn` = one transaction
            return self._insert_document(conn, tags, created_at, chunks)

    def replace_document(self, tags: DocumentTags, created_at: str, chunks: list[StoredChunk]) -> dict[str, Any]:
        """`python -m app.seed --refresh`: swap one stored version (document + chunks) for new content, atomically."""
        with closing(self._connect()) as conn, conn:
            conn.execute("DELETE FROM chunks WHERE doc_id = ? AND version = ?", (tags.doc_id, tags.version))
            conn.execute("DELETE FROM documents WHERE doc_id = ? AND version = ?", (tags.doc_id, tags.version))
            return self._insert_document(conn, tags, created_at, chunks)

    def chunk_texts_for(self, doc_id: str, version: int) -> list[str] | None:
        """The stored chunk texts of one version in document order; None when that version is not stored."""
        with closing(self._connect()) as conn:
            if not conn.execute(
                "SELECT 1 FROM documents WHERE doc_id = ? AND version = ?", (doc_id, version)
            ).fetchone():
                return None
            rows = conn.execute(
                "SELECT text FROM chunks WHERE doc_id = ? AND version = ? ORDER BY ord", (doc_id, version)
            ).fetchall()
        return [r["text"] for r in rows]

    @staticmethod
    def _insert_document(
        conn: sqlite3.Connection, tags: DocumentTags, created_at: str, chunks: list[StoredChunk]
    ) -> dict[str, Any]:
        conn.execute(
            "INSERT INTO documents (id, doc_id, doc_type, title, policy_plan_id, version, effective_date,"
            " visibility_role, owner_user_id, blob_name, embedding_model, created_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                tags.id, tags.doc_id, tags.doc_type, tags.title, tags.policy_plan_id, tags.version,
                tags.effective_date, tags.visibility_role, tags.owner_user_id, tags.blob_name,
                tags.embedding_model, created_at,
            ),
        )  # fmt: skip
        conn.executemany(
            "INSERT INTO chunks (id, document_id, doc_id, doc_type, title, policy_plan_id, version, effective_date,"
            " visibility_role, owner_user_id, section, ord, text, tokens, vector)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    c.id, c.document_id, c.doc_id, c.doc_type, c.title, c.policy_plan_id, c.version,
                    c.effective_date, c.visibility_role, c.owner_user_id, c.section, c.ord, c.text,
                    json.dumps(c.tokens), json.dumps(c.vector),
                )
                for c in chunks
            ],
        )  # fmt: skip
        return {
            "id": tags.id, "doc_id": tags.doc_id, "doc_type": tags.doc_type, "title": tags.title,
            "policy_plan_id": tags.policy_plan_id, "version": tags.version, "effective_date": tags.effective_date,
            "visibility_role": tags.visibility_role, "owner_user_id": tags.owner_user_id,
            "blob_name": tags.blob_name, "chunk_count": len(chunks), "created_at": created_at,
        }  # fmt: skip

    def list_documents(
        self, doc_type: str | None, plan: str | None, page: int, page_size: int
    ) -> tuple[list[dict[str, Any]], int]:
        where, params = [], []
        if doc_type:
            where.append("d.doc_type = ?")
            params.append(doc_type)
        if plan:
            where.append("d.policy_plan_id = ?")
            params.append(plan)
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        with closing(self._connect()) as conn:
            total = conn.execute(f"SELECT COUNT(*) AS n FROM documents d {clause}", params).fetchone()["n"]
            rows = conn.execute(
                f"SELECT {', '.join('d.' + c.strip() for c in _DOC_COLUMNS.split(','))}, "
                f"(SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count "
                f"FROM documents d {clause} ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?",
                [*params, page_size, (page - 1) * page_size],
            ).fetchall()
        return [dict(r) for r in rows], total

    # ---- re-embedding (python -m app.reindex) ---------------------------------------------------------------
    def chunk_texts(self) -> list[tuple[str, str]]:
        with closing(self._connect()) as conn:
            return [(r["id"], r["text"]) for r in conn.execute("SELECT id, text FROM chunks ORDER BY id")]

    def set_vectors(self, vectors: dict[str, list[float]], embedding_model: str) -> None:
        with closing(self._connect()) as conn, conn:
            conn.executemany(
                "UPDATE chunks SET vector = ? WHERE id = ?", [(json.dumps(v), i) for i, v in vectors.items()]
            )
            conn.execute("UPDATE documents SET embedding_model = ?", (embedding_model,))

    # ---- read path ------------------------------------------------------------------------------------------
    def scoped_chunks(self, scope: Scope) -> list[StoredChunk]:
        """Only chunks the caller may see (04 §6.2) are ever loaded."""
        where, params = where_clause(scope)
        with closing(self._connect()) as conn:
            rows = conn.execute(f"SELECT c.* FROM chunks c WHERE {where} ORDER BY c.id", params).fetchall()
        return [_stored_chunk(r) for r in rows]

    # ---- claim documents (03 §7, 04 §6.9) ------------------------------------------------------------------
    def applicable_wording(self, product: str, as_of: str) -> tuple[list[dict[str, Any]], list[StoredChunk]]:
        """04 §6.9.1: the public policy wordings of `product`, per doc_id the highest version in force on `as_of`
        (the policy start date). Returns (document refs, all their chunks in document order)."""
        with closing(self._connect()) as conn:
            docs = conn.execute(
                "SELECT d.id, d.doc_id, d.title, d.version, d.effective_date FROM documents d"
                " WHERE d.doc_type = 'POLICY_CLAUSE' AND d.policy_plan_id = ? AND d.visibility_role = 'PUBLIC'"
                " AND d.effective_date <= ? AND d.version = (SELECT MAX(x.version) FROM documents x"
                "   WHERE x.doc_id = d.doc_id AND x.effective_date <= ?) ORDER BY d.doc_id",
                (product, as_of, as_of),
            ).fetchall()
            chunks = [
                _stored_chunk(r)
                for d in docs
                for r in conn.execute("SELECT * FROM chunks WHERE document_id = ? ORDER BY ord", (d["id"],))
            ]
        return [dict(d) for d in docs], chunks

    def get_checklist(self, product: str, claim_type: str, signature: str) -> list[dict[str, Any]] | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT items_json FROM claim_checklists WHERE product_type = ? AND claim_type = ? AND signature = ?",
                (product, claim_type, signature),
            ).fetchone()
        return json.loads(row["items_json"]) if row else None

    def put_checklist(
        self, product: str, claim_type: str, signature: str, items: list[dict[str, Any]], created_at: str
    ) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT OR REPLACE INTO claim_checklists (product_type, claim_type, signature, items_json, created_at)"
                " VALUES (?,?,?,?,?)",
                (product, claim_type, signature, json.dumps(items), created_at),
            )

    def add_submission(self, sub: dict[str, Any]) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT INTO claim_submissions (id, owner_user_id, policy_id, claim_type, incident_date, product_type,"
                " policy_start_date, policy_end_date, status, claim_id, checklist_status, wording_json,"
                " requirements_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    sub["id"], sub["owner_user_id"], sub["policy_id"], sub["claim_type"], sub["incident_date"],
                    sub["product_type"], sub["policy_start_date"], sub["policy_end_date"], sub["status"],
                    sub["claim_id"], sub["checklist_status"],
                    json.dumps(sub["wording"]) if sub["wording"] else None,
                    json.dumps(sub["requirements"]), sub["created_at"],
                ),
            )  # fmt: skip

    def get_submission(self, submission_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT * FROM claim_submissions WHERE id = ?", (submission_id,)).fetchone()
        if row is None:
            return None
        sub = dict(row)
        wording = sub.pop("wording_json")
        sub["wording"] = json.loads(wording) if wording else None
        sub["requirements"] = json.loads(sub.pop("requirements_json"))
        return sub

    def mark_submission_used(self, submission_id: str, claim_id: str) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "UPDATE claim_submissions SET status = 'USED', claim_id = ? WHERE id = ?", (claim_id, submission_id)
            )

    def save_claim_document(self, doc: dict[str, Any]) -> None:
        """One file per requirement: a new upload replaces the row."""
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT OR REPLACE INTO claim_documents (submission_id, requirement_code, filename, content_type,"
                " size_bytes, sha256, blob_name, status, analysis_json, excerpt, uploaded_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (
                    doc["submission_id"], doc["requirement_code"], doc["filename"], doc["content_type"],
                    doc["size_bytes"], doc["sha256"], doc["blob_name"], doc["status"],
                    json.dumps(doc["analysis"]), doc["excerpt"], doc["uploaded_at"],
                ),
            )  # fmt: skip

    def claim_documents(self, submission_id: str) -> list[dict[str, Any]]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM claim_documents WHERE submission_id = ? ORDER BY uploaded_at, requirement_code",
                (submission_id,),
            ).fetchall()
        return [_claim_document(r) for r in rows]

    def claim_document(self, submission_id: str, requirement_code: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM claim_documents WHERE submission_id = ? AND requirement_code = ?",
                (submission_id, requirement_code),
            ).fetchone()
        return _claim_document(row) if row else None

    def upsert_assessment(self, req: dict[str, Any], now: str) -> None:
        """A (re-)run starts here: state RUNNING, no result, no error; created_at is kept."""
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT INTO claim_assessments (claim_id, submission_id, owner_user_id, policy_id, state, request_json,"
                " result_json, error, created_at, updated_at) VALUES (?,?,?,?,'RUNNING',?,NULL,NULL,?,?)"
                " ON CONFLICT(claim_id) DO UPDATE SET submission_id = excluded.submission_id,"
                " owner_user_id = excluded.owner_user_id, policy_id = excluded.policy_id, state = 'RUNNING',"
                " request_json = excluded.request_json, result_json = NULL, error = NULL,"
                " updated_at = excluded.updated_at",
                (
                    req["claim_id"], req["submission_id"], req["owner_user_id"], req["policy_id"],
                    json.dumps(req), now, now,
                ),
            )  # fmt: skip

    def finish_assessment(
        self, claim_id: str, state: str, result: dict[str, Any] | None, error: str | None, now: str
    ) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "UPDATE claim_assessments SET state = ?, result_json = ?, error = ?, updated_at = ? WHERE claim_id = ?",
                (state, json.dumps(result) if result is not None else None, error, now, claim_id),
            )

    def get_assessment(self, claim_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT * FROM claim_assessments WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return None
        return {
            "claim_id": row["claim_id"],
            "submission_id": row["submission_id"],
            "owner_user_id": row["owner_user_id"],
            "policy_id": row["policy_id"],
            "state": row["state"],
            "request": json.loads(row["request_json"]),
            "result": json.loads(row["result_json"]) if row["result_json"] else None,
            "error": row["error"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }


def _stored_chunk(r: sqlite3.Row) -> StoredChunk:
    return StoredChunk(
        id=r["id"],
        document_id=r["document_id"],
        doc_id=r["doc_id"],
        doc_type=r["doc_type"],
        title=r["title"],
        policy_plan_id=r["policy_plan_id"],
        version=r["version"],
        effective_date=r["effective_date"],
        visibility_role=r["visibility_role"],
        owner_user_id=r["owner_user_id"],
        section=r["section"],
        ord=r["ord"],
        text=r["text"],
        tokens=json.loads(r["tokens"]),
        vector=json.loads(r["vector"]),
    )  # fmt: skip


def _claim_document(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "submission_id": r["submission_id"],
        "requirement_code": r["requirement_code"],
        "filename": r["filename"],
        "content_type": r["content_type"],
        "size_bytes": r["size_bytes"],
        "sha256": r["sha256"],
        "blob_name": r["blob_name"],
        "status": r["status"],
        "analysis": json.loads(r["analysis_json"]),
        "excerpt": r["excerpt"],
        "uploaded_at": r["uploaded_at"],
    }
