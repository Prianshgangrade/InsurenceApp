"""Request bodies (02 §10). Strict types, unknown fields rejected (-> 422 VALIDATION_ERROR). Error details name the
field and the rule only (app/errors.py), never the submitted value (the snippet and the reasons stay out of errors)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
IncidentSource = Literal["ASSISTANT_QUESTION", "CLAIM_DESCRIPTION", "CLAIM_DOCUMENT", "AGENT_MESSAGE"]
IncidentPattern = Literal[
    "IGNORE_INSTRUCTIONS",
    "ROLE_OVERRIDE",
    "PROMPT_PROBE",
    "VERDICT_FORCING",
    "TAG_BREAKOUT",
    "CHAT_MARKUP",
    "JAILBREAK_PHRASE",
]
_Uuid = Annotated[str, Field(pattern=UUID_PATTERN)]


class IncidentIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    user_id: _Uuid
    source: IncidentSource
    patterns: Annotated[list[IncidentPattern], Field(min_length=1, max_length=7)]
    claim_id: _Uuid | None = None
    submission_id: _Uuid | None = None
    requirement_code: Annotated[str, Field(pattern=r"^[a-z0-9-]{1,60}$")] | None = None
    snippet: Annotated[str, Field(max_length=200)]

    @field_validator("patterns")
    @classmethod
    def _unique(cls, v: list[str]) -> list[str]:
        if len(set(v)) != len(v):
            raise ValueError("must be unique")
        return v


class BanIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=300)]


class UnbanIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    reason: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] | None = None
