"""Environment configuration. Variable names are fixed by context/01 §7: Policy owns POLICY_DATABASE_URL and calls
Underwriting, Billing and Notify (call graph 01 §4: A, B, G). Peer URLs default to http://localhost:<port> (01 §2)."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    port: int = 8001
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    policy_database_url: str = Field(min_length=1)
    underwriting_service_url: str = "http://localhost:8003"
    billing_service_url: str = "http://localhost:8004"
    notify_service_url: str = "http://localhost:8005"
