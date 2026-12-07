"""Environment configuration. Variable names are fixed by context/01 §7 (this service owns ONLY NOTIFY_MONGO_URL)."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    port: int = 8005
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    notify_mongo_url: str = Field(min_length=1)
