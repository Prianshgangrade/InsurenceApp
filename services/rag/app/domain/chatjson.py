"""Parses a Chat Completions reply that must be ONE JSON object (code fences tolerated). Raises ValueError otherwise."""

import json
import re
from typing import Any


def parse_json_reply(reply: dict[str, Any]) -> dict[str, Any]:
    try:
        text = reply["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        raise ValueError("unexpected chat reply shape") from None
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", str(text).strip())
    try:
        data = json.loads(text)
    except ValueError:
        raise ValueError("chat reply is not JSON") from None
    if not isinstance(data, dict):
        raise ValueError("chat reply is not a JSON object")
    return data
