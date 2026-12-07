"""Scope resolver (04 §6.2): turns the caller's identity into a filter that is applied BEFORE retrieval.

Returned as a SQL fragment over `chunks c` so a disallowed chunk is never loaded, never scored and never reaches the
LLM. The rule lives only here.
"""

from app.domain.models import Scope


def where_clause(scope: Scope) -> tuple[str, list[str]]:
    sql = [
        "c.effective_date <= ?",
        # only the newest version of each document that is already in force is searchable
        "c.version = (SELECT MAX(d.version) FROM documents d WHERE d.doc_id = c.doc_id AND d.effective_date <= ?)",
    ]
    params: list[str] = [scope.today, scope.today]
    if scope.role != "ADMIN":
        sql.append("(c.visibility_role = 'PUBLIC' OR (c.visibility_role = 'OWNER' AND c.owner_user_id = ?))")
        params.append(scope.user_id)
    if scope.plan:
        sql.append("(c.policy_plan_id IS NULL OR c.policy_plan_id = ?)")
        params.append(scope.plan)
    return " AND ".join(sql), params
