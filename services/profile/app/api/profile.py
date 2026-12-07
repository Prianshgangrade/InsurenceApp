"""Client details (02 §9). PII is decrypted only in memory, only to build a masked view (or, for the owner, a reveal),
and nothing sensitive is ever logged or put in an event (04 §8)."""

import re
from datetime import date
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request, Response

from app.deps import Admin, Client, Clock, CryptoDep, CurrentUser, StoreDep
from app.domain.crypto import NORMALIZERS
from app.domain.masking import LABELS, PROFILE_FIELDS, address_text, mask_address, mask_field, mask_profile
from app.domain.timeutil import to_iso
from app.errors import ApiError, validation_error
from app.schemas import ProfileInput, RevealIn

router = APIRouter()
_VALID = {
    "email": re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$"),
    "phone": re.compile(r"^[6-9][0-9]{9}$"),
    "pan": re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$"),
}


def _event(
    event_type: str, summary: str, actor: CurrentUser, entity_id: str | None, data: dict[str, Any]
) -> dict[str, Any]:
    """Audit event (02 §7). `summary` and `data` carry NO PII - not even masked values."""
    return {
        "event_type": event_type,
        "actor_user_id": actor.id,
        "actor_role": actor.role,
        "entity_type": "USER",
        "entity_id": entity_id,
        "summary": summary,
        "data": data,
        "recipient_user_id": None,
        "notification": None,
    }


def _emit(request: Request, event: dict[str, Any]) -> None:
    request.app.state.notify.emit(event, request.state.request_id)  # best-effort (01 §5)


def _view(row: dict[str, Any], data: dict[str, Any]) -> dict[str, Any]:
    """The Profile of 02 §9: every value masked."""
    return {
        "user_id": row["user_id"],
        **mask_profile(data),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _age_on(dob: str, today: date) -> int:
    born = date.fromisoformat(dob)
    return today.year - born.year - ((today.month, today.day) < (born.month, born.day))


@router.get("/profile")
def get_profile(user: Client, store: StoreDep, crypto: CryptoDep) -> dict[str, Any]:
    row = store.get(user.id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "No profile yet")
    return _view(row, crypto.decrypt(row["data_enc"]))


@router.put("/profile")
def put_profile(
    body: ProfileInput,
    request: Request,
    response: Response,
    user: Client,
    store: StoreDep,
    crypto: CryptoDep,
    clock: Clock,
) -> dict[str, Any]:
    now = clock()
    if not 18 <= _age_on(body.date_of_birth, now.date()) <= 99:
        raise validation_error("date_of_birth", "age must be between 18 and 99")
    data = body.model_dump()
    created = store.upsert(
        user.id,
        crypto.encrypt(data),
        crypto.blind_index("email", NORMALIZERS["email"](body.email)),
        crypto.blind_index("phone", NORMALIZERS["phone"](body.phone)),
        crypto.blind_index("pan", NORMALIZERS["pan"](body.pan)) if body.pan else None,
        to_iso(now),
    )
    response.status_code = 201 if created else 200
    row = store.get(user.id)
    assert row is not None
    if created:
        _emit(request, _event("PROFILE_CREATED", "Client details created", user, user.id, {}))
    else:
        _emit(request, _event("PROFILE_UPDATED", "Client details updated", user, user.id, {}))
    return _view(row, data)


@router.post("/profile/reveal")
def reveal(body: RevealIn, request: Request, user: Client, store: StoreDep, crypto: CryptoDep) -> dict[str, Any]:
    row = store.get(user.id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "No profile yet")
    data = crypto.decrypt(row["data_enc"])
    _emit(request, _event("PROFILE_REVEALED", "Client details revealed", user, user.id, {"fields": list(body.fields)}))
    return {"values": {field: data.get(field) for field in body.fields}}


@router.get("/profile/search")
def search(
    user: Client,
    store: StoreDep,
    crypto: CryptoDep,
    q: Annotated[str, Query(min_length=2, max_length=60)],
) -> dict[str, Any]:
    needle = q.strip().lower()
    if len(needle) < 2:
        raise validation_error("q", "must be at least 2 characters")
    row = store.get(user.id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "No profile yet")
    data = crypto.decrypt(row["data_enc"])
    items = []
    for field in PROFILE_FIELDS:
        value = data.get(field)
        if value is None:
            continue
        text = address_text(value) if field == "address" else value
        if needle in text.lower() or needle in LABELS[field].lower():
            shown = address_text(mask_address(value)) if field == "address" else mask_field(field, value)
            items.append({"field": field, "label": LABELS[field], "value": shown})
    return {"items": items}


@router.get("/profile/customers")
def customers(
    request: Request,
    admin: Admin,
    store: StoreDep,
    crypto: CryptoDep,
    email: str | None = None,
    phone: str | None = None,
    pan: str | None = None,
) -> dict[str, Any]:
    given = {k: v for k, v in (("email", email), ("phone", phone), ("pan", pan)) if v is not None}
    if len(given) != 1:
        raise validation_error("query", "provide exactly one of email, phone or pan")
    ((kind, raw),) = given.items()
    normalized = NORMALIZERS[kind](raw)
    if not _VALID[kind].match(normalized):
        raise validation_error(kind, f"not a valid {kind}")
    row = store.find_by_index(kind, crypto.blind_index(kind, normalized))
    items = []
    if row is not None:
        data = crypto.decrypt(row["data_enc"])
        items.append(
            {
                "user_id": row["user_id"],
                "full_name": mask_field("full_name", data["full_name"]),
                "email": mask_field("email", data["email"]),
                "phone": mask_field("phone", data["phone"]),
                "updated_at": row["updated_at"],
            }
        )
    found_id = row["user_id"] if row else None
    _emit(
        request,
        _event("PROFILE_LOOKUP", "Customer lookup performed", admin, found_id, {"by": kind, "found": row is not None}),
    )
    return {"items": items}
