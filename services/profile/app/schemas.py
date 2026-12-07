"""Request bodies (02 §9). Strict types, unknown fields rejected (-> 422 VALIDATION_ERROR). Error details name the field
and the rule only (app/errors.py), never the submitted value."""

import re
from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

ProfileField = Literal["full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address"]
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")


def _trimmed(min_length: int, max_length: int):
    return Annotated[str, StringConstraints(strip_whitespace=True, min_length=min_length, max_length=max_length)]


class AddressIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    line1: _trimmed(3, 120)
    city: _trimmed(2, 60)
    state: _trimmed(2, 60)
    pincode: Annotated[str, Field(pattern=r"^[1-9][0-9]{5}$")]


class ProfileInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    full_name: _trimmed(2, 100)
    date_of_birth: str
    phone: Annotated[str, Field(pattern=r"^[6-9][0-9]{9}$")]
    email: Annotated[str, Field(max_length=120)]
    pan: Annotated[str, Field(pattern=r"^[A-Z]{5}[0-9]{4}[A-Z]$")] | None
    aadhaar_last4: Annotated[str, Field(pattern=r"^[0-9]{4}$")] | None  # the full Aadhaar number is never accepted
    address: AddressIn

    @field_validator("date_of_birth")
    @classmethod
    def _real_date(cls, v: str) -> str:
        if not _DATE_RE.match(v):
            raise ValueError("must be YYYY-MM-DD")
        try:
            date.fromisoformat(v)
        except ValueError:
            raise ValueError("not a real calendar date") from None
        return v

    @field_validator("email")
    @classmethod
    def _valid_email(cls, v: str) -> str:
        if not _EMAIL_RE.match(v):
            raise ValueError("must be a valid email address")
        return v


class RevealIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    fields: Annotated[list[ProfileField], Field(min_length=1, max_length=7)]

    @field_validator("fields")
    @classmethod
    def _unique(cls, v: list[str]) -> list[str]:
        if len(set(v)) != len(v):
            raise ValueError("fields must be unique")
        return v
