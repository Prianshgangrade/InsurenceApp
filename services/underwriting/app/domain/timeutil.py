"""ISO-8601 UTC with milliseconds and `Z` (CLAUDE.md): 2026-12-01T10:15:30.123Z."""

from datetime import UTC, datetime


def utc_now() -> datetime:
    """Current UTC time truncated to milliseconds, so stored and serialized values agree exactly."""
    now = datetime.now(UTC)
    return now.replace(microsecond=(now.microsecond // 1000) * 1000)


def _aware(value: datetime) -> datetime:
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def to_iso(value: datetime) -> str:
    value = _aware(value)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def epoch_ms(value: datetime) -> int:
    """Score for the `uw:assessments:recent` ZSET (03 §3)."""
    value = _aware(value)
    return int(value.timestamp()) * 1000 + value.microsecond // 1000
