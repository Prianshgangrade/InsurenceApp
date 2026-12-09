"""The self-service agent (02 §11): send a message, list / read own conversations. CLIENT only."""

from typing import Annotated, Any

from fastapi import APIRouter, Path, Query, Request

from app.deps import UUID_PATTERN, Client
from app.errors import ApiError
from app.schemas import AgentMessageIn

router = APIRouter()


@router.post("/agents/assistant/messages")
def send_message(body: AgentMessageIn, user: Client, request: Request) -> dict[str, Any]:
    agent = request.app.state.agent
    return agent.turn(user.id, user.role, body.conversation_id, body.message, request.state.request_id)


@router.get("/agents/assistant/conversations")
def list_conversations(
    user: Client,
    request: Request,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    items, total = request.app.state.store.list_conversations(user.id, page, page_size)
    return {"items": items, "page": page, "page_size": page_size, "total": total}


@router.get("/agents/assistant/conversations/{conversation_id}")
def get_conversation(
    conversation_id: Annotated[str, Path(pattern=UUID_PATTERN)], user: Client, request: Request
) -> dict[str, Any]:
    store = request.app.state.store
    conversation = store.get_conversation(conversation_id, user.id)
    if conversation is None:  # missing or someone else's: indistinguishable on purpose
        raise ApiError(404, "NOT_FOUND", "Conversation not found")
    messages = store.conversation_messages(conversation_id)
    return {
        "id": conversation["id"],
        "agent": conversation["agent"],
        "title": conversation["title"],
        "message_count": len(messages),
        "created_at": conversation["created_at"],
        "updated_at": conversation["updated_at"],
        "messages": messages,
    }
