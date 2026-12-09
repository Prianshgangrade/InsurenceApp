"""Request bodies (02 §11). Unknown fields -> 422 VALIDATION_ERROR."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.deps import UUID_PATTERN


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AgentMessageIn(_Strict):
    conversation_id: str | None = Field(default=None, pattern=UUID_PATTERN)
    message: str = Field(min_length=1, max_length=1000)


class PreferencesIn(_Strict):
    email_updates: bool


class ClaimDraftIn(_Strict):
    message: str = Field(min_length=10, max_length=2000)
    policy_id: str | None = Field(default=None, pattern=UUID_PATTERN)


class PlanAdviceIn(_Strict):
    message: str = Field(min_length=3, max_length=1000)
    product_type: Literal["AUTO", "HEALTH", "HOME"] | None = None
