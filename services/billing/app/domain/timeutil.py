"""ISO-8601 UTC with milliseconds and `Z` (CLAUDE.md): 2026-12-01T10:15:30.123Z. Dates are YYYY-MM-DD (UTC)."""

from datetime import UTC, date, datetime


def utc_now() -> datetime:
    """Current UTC time truncated to milliseconds, so stored and serialized values agree exactly."""
    now = datetime.now(UTC)
    return now.replace(microsecond=(now.microsecond // 1000) * 1000)


def to_iso(value: datetime) -> str:
    value = value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def utc_date(value: datetime) -> date:
    return (value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)).date()
