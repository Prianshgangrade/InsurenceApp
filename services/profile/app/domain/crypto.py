"""Field-level protection (04 §8.1): the whole profile is one Fernet token, and exact-match lookups use HMAC-SHA256
blind indexes under a sub-key derived from PII_ENCRYPTION_KEY (the raw Fernet key is never used as the index key)."""

import base64
import hashlib
import hmac
import json
import re
from typing import Any

from cryptography.fernet import Fernet

_INDEX_LABEL = b"profile-blind-index-v1"


def normalize_email(value: str) -> str:
    return value.strip().lower()


def normalize_phone(value: str) -> str:
    """10 digits: spaces/hyphens and an optional +91 / 91 / 0 prefix are dropped."""
    digits = re.sub(r"\D", "", value)
    if len(digits) == 12 and digits.startswith("91"):
        return digits[2:]
    if len(digits) == 11 and digits.startswith("0"):
        return digits[1:]
    return digits


def normalize_pan(value: str) -> str:
    return value.strip().upper()


NORMALIZERS = {"email": normalize_email, "phone": normalize_phone, "pan": normalize_pan}


class PiiCrypto:
    def __init__(self, key: str):
        raw = key.encode()
        self._fernet = Fernet(raw)
        self._index_key = hmac.new(base64.urlsafe_b64decode(raw), _INDEX_LABEL, hashlib.sha256).digest()

    def encrypt(self, data: dict[str, Any]) -> str:
        return self._fernet.encrypt(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).decode()

    def decrypt(self, token: str) -> dict[str, Any]:
        """Raises cryptography.fernet.InvalidToken when the key is wrong or the token was tampered with."""
        return json.loads(self._fernet.decrypt(token.encode()))

    def blind_index(self, field: str, normalized_value: str) -> str:
        message = f"{field}:{normalized_value}".encode()
        return hmac.new(self._index_key, message, hashlib.sha256).hexdigest()
