"""ISO-8601 UTC with milliseconds and `Z` (CLAUDE.md): 2026-12-01T10:15:30.123Z; dates are YYYY-MM-DD (UTC)."""

import re
from datetime import UTC, date, datetime

_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def utc_now() -> datetime:
    """Current UTC time truncated to milliseconds, so stored and serialized values agree exactly."""
    now = datetime.now(UTC)
    return now.replace(microsecond=(now.microsecond // 1000) * 1000)


def to_utc(value: datetime) -> datetime:
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def utc_date(value: datetime) -> date:
    """The UTC calendar date of an instant (04 §2: start_date = UTC date of paid_at; 'today' is UTC)."""
    return to_utc(value).date()


def to_iso(value: datetime) -> str:
    value = to_utc(value)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def parse_iso(text: str) -> datetime:
    """Strict inverse of to_iso. Raises ValueError for anything else (no ms, no Z, impossible dates)."""
    if not _ISO_RE.match(text):
        raise ValueError("expected YYYY-MM-DDTHH:MM:SS.mmmZ")
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=UTC)


def parse_date(text: str) -> date:
    """Strict YYYY-MM-DD. Raises ValueError for other formats and impossible dates (2026-13-45)."""
    if not _DATE_RE.match(text):
        raise ValueError("expected YYYY-MM-DD")
    return date.fromisoformat(text)
