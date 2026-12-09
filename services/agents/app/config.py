"""Environment configuration. Names are fixed by context/01 §7."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", hide_input_in_errors=True)

    port: int = 8009
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    agents_database_path: str = "./agents.sqlite3"
    policy_service_url: str = "http://localhost:8001"
    claims_service_url: str = "http://localhost:8002"
    billing_service_url: str = "http://localhost:8004"
    notify_service_url: str = "http://localhost:8005"
    rag_service_url: str = "http://localhost:8006"
    security_service_url: str = "http://localhost:8008"
    agents_poll_seconds: int = Field(default=60, ge=0)
    agents_mail_dir: str = "./outbox"
    agents_copilot_enabled: bool = True
    foundry_endpoint: str = ""
    foundry_api_key: str = ""
    foundry_chat_deployment: str = ""

    @property
    def foundry_enabled(self) -> bool:
        return bool(self.foundry_endpoint and self.foundry_api_key and self.foundry_chat_deployment)
