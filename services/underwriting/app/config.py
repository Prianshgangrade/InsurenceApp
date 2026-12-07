"""Environment configuration. Variable names are fixed by context/01 §7 (this service owns ONLY
UNDERWRITING_REDIS_URL and has no peer URLs: it is a leaf service)."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    port: int = 8003
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    underwriting_redis_url: str = Field(min_length=1)
