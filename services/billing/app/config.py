"""Environment configuration. Variable names are fixed by context/01 §7: billing owns ONLY BILLING_DATABASE_URL and
calls Policy (C), Claims (F) and Notify (G). Peer URLs default to http://localhost:<port> (01 §2)."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    port: int = 8004
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    billing_database_url: str = Field(min_length=1)
    policy_service_url: str = "http://localhost:8001"
    claims_service_url: str = "http://localhost:8002"
    notify_service_url: str = "http://localhost:8005"
