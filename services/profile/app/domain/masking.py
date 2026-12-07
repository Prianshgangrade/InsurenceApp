"""Masking rules (04 §8). Pure functions; every API response is built from these - there is no unmasked path except the
owner-only reveal."""

from typing import Any

PROFILE_FIELDS = ("full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address")
LABELS = {
    "full_name": "Full name",
    "date_of_birth": "Date of birth",
    "phone": "Phone",
    "email": "Email",
    "pan": "PAN",
    "aadhaar_last4": "Aadhaar (last 4)",
    "address": "Address",
}


def mask_name(value: str) -> str:
    """First letter of each word, `*` for every other letter: Alice Sharma -> A**** S*****."""
    return " ".join(word[0] + "*" * (len(word) - 1) for word in value.split())


def mask_dob(value: str) -> str:
    """Year only: 1990-05-17 -> 1990-**-**."""
    return f"{value[:4]}-**-**"


def mask_phone(value: str) -> str:
    """Last 4 digits: 9876543210 -> ******3210."""
    return "*" * max(len(value) - 4, 0) + value[-4:]


def mask_email(value: str) -> str:
    """First char of the local part + ***@ + domain: alice@example.com -> a***@example.com."""
    local, _, domain = value.rpartition("@")
    return f"{local[:1]}***@{domain}"


def mask_pan(value: str) -> str:
    """First 5 + **** + last: ABCDE1234F -> ABCDE****F."""
    return f"{value[:5]}****{value[-1:]}"


def mask_aadhaar_last4(value: str) -> str:
    """XXXX XXXX + the 4 digits."""
    return f"XXXX XXXX {value}"


def mask_address(address: dict[str, str]) -> dict[str, str]:
    """line1: first 3 characters + ***; pincode: first 3 digits + ***; city and state as is."""
    return {
        "line1": f"{address['line1'][:3]}***",
        "city": address["city"],
        "state": address["state"],
        "pincode": f"{address['pincode'][:3]}***",
    }


def mask_field(field: str, value: Any) -> Any:
    """Masked form of one profile field (None stays None)."""
    if value is None:
        return None
    return {
        "full_name": mask_name,
        "date_of_birth": mask_dob,
        "phone": mask_phone,
        "email": mask_email,
        "pan": mask_pan,
        "aadhaar_last4": mask_aadhaar_last4,
        "address": mask_address,
    }[field](value)


def mask_profile(data: dict[str, Any]) -> dict[str, Any]:
    return {field: mask_field(field, data.get(field)) for field in PROFILE_FIELDS}


def address_text(address: dict[str, str]) -> str:
    return ", ".join(address[k] for k in ("line1", "city", "state", "pincode"))
