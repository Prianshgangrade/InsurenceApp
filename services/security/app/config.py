"""Environment configuration. Names are fixed by context/01 §7."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", hide_input_in_errors=True)

    port: int = 8008
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    security_database_path: str = "./security.sqlite3"
    notify_service_url: str = "http://localhost:8005"
