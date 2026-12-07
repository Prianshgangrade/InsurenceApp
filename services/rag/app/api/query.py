"""POST /rag/query (02 §8): scope -> retrieve -> gate -> generate -> verify, then one audit event (call H)."""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request

from app.clients.security import report_incident
from app.deps import Clock, CurrentUser, StoreDep, current_user
from app.domain.models import Scope
from app.domain.pipeline import Outcome, run_query
from app.domain.redact import redact
from app.domain.screening import screen
from app.errors import validation_error
from app.schemas import RagQueryIn

router = APIRouter()


def _event(outcome: Outcome, user: CurrentUser, question: str) -> dict[str, Any]:
    escalated = outcome.status == "ESCALATED"
    event: dict[str, Any] = {
        "event_type": "RAG_QUERY_ESCALATED" if escalated else "RAG_QUERY_ANSWERED",
        "actor_user_id": user.id,
        "actor_role": user.role,
        "entity_type": "USER",
        "entity_id": user.id,
        "summary": "Assistant escalated a question" if escalated else "Assistant answered a question",
        "data": {
            "query_id": outcome.query_id,
            "status": outcome.status,
            "confidence": outcome.confidence,
            "escalation_reason": outcome.escalation_reason,
            "doc_ids": outcome.doc_ids,
            "question": question[:200],
        },
        "recipient_user_id": None,
        "notification": None,
    }
    if escalated:
        event["recipient_user_id"] = user.id
        event["notification"] = {
            "title": "Question escalated",
            "message": (
                "We couldn't answer your question from our documents, so it has been passed to a claims officer."
            ),
        }
    return event


@router.post("/rag/query")
def query(
    body: RagQueryIn,
    request: Request,
    store: StoreDep,
    clock: Clock,
    user: Annotated[CurrentUser, Depends(current_user)],
) -> dict[str, Any]:
    state = request.app.state
    question, pii_removed = redact(body.question)  # 04 §6.8: nothing below ever sees the original text
    if user.role == "CLIENT":  # 04 §6.10: only a CLIENT's text is screened; a hit never reaches the model
        hit = screen(question)
        if hit.hit:
            report_incident(
                state.security,
                user_id=user.id,
                source="ASSISTANT_QUESTION",
                screening=hit,
                request_id=request.state.request_id,
            )
            raise validation_error(
                "question", "looks like an instruction to the assistant; please ask a plain question"
            )
    scope = Scope(role=user.role, user_id=user.id, today=clock().strftime("%Y-%m-%d"), plan=body.policy_plan_id)
    outcome = run_query(
        store,
        state.generator,
        state.embedder,
        scope,
        question,
        state.settings.rag_confidence_threshold,
        request.state.request_id,
    )
    state.notify.emit(_event(outcome, user, question), request.state.request_id)  # best-effort (01 §5)
    return {**outcome.body(), "pii_removed": pii_removed}
