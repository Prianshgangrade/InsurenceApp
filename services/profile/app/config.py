"""Environment configuration. Names are fixed by context/01 §7. PII_ENCRYPTION_KEY is REQUIRED and must be a valid
Fernet key: the service refuses to start otherwise. Pydantic hides inputs in errors, so a bad key is never echoed."""

from cryptography.fernet import Fernet
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", hide_input_in_errors=True)

    port: int = 8007
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    profile_database_path: str = "./profile.sqlite3"
    notify_service_url: str = "http://localhost:8005"
    pii_encryption_key: str

    @field_validator("pii_encryption_key")
    @classmethod
    def _valid_fernet_key(cls, value: str) -> str:
        try:
            Fernet(value.encode())
        except (ValueError, TypeError):
            raise ValueError(
                "PII_ENCRYPTION_KEY must be a valid Fernet key (32 url-safe base64 bytes); "
                "generate one with: python -m app.keygen"
            ) from None
        return value
