"""Environment configuration. Names are fixed by context/01 §7: this service owns RAG_DATABASE_PATH and its Blob
container, calls Notify (NOTIFY_SERVICE_URL), reports to Security (SECURITY_SERVICE_URL) and uses Microsoft Foundry
for models. Everything Azure is optional: with nothing set it runs on a local blob folder, the hashing embedder and
the extractive generator."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    port: int = 8006
    internal_api_key: str = Field(min_length=1)
    log_level: str = "info"
    rag_database_path: str = "./rag.sqlite3"
    notify_service_url: str = "http://localhost:8005"
    policy_service_url: str = "http://localhost:8001"  # call J (claim documents): policy facts + start date
    security_service_url: str = "http://localhost:8008"  # call L (injection screening): incident reports
    rag_confidence_threshold: float = Field(default=0.35, ge=0.0, le=1.0)

    # Azure Blob Storage (document sources). Connection string wins; else account URL + DefaultAzureCredential.
    azure_storage_connection_string: str | None = None
    azure_storage_account_url: str | None = None
    azure_storage_container: str = "rag-documents"
    rag_local_blob_dir: str = "./blobs"  # used when no Azure storage setting is present

    # Microsoft Foundry (OpenAI-compatible endpoint, e.g. https://<resource>.openai.azure.com/openai/v1)
    foundry_endpoint: str | None = None
    foundry_api_key: str | None = None
    foundry_chat_deployment: str | None = None
    foundry_embedding_deployment: str | None = None
