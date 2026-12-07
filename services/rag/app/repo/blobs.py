"""Document source storage (03 §7): Azure Blob Storage, with a local-folder fallback for development.

Both implementations raise only BlobNotFound / BlobUnavailable, so callers never see SDK exception types.
"""

import logging
from contextlib import suppress
from pathlib import Path
from typing import Any, Protocol

log = logging.getLogger("rag")


class BlobNotFound(Exception):
    pass


class BlobUnavailable(Exception):
    pass


class BlobStore(Protocol):
    kind: str

    def bootstrap(self) -> None: ...
    def put(self, name: str, data: bytes, content_type: str = "text/markdown") -> None: ...
    def get(self, name: str) -> bytes: ...


class LocalBlobStore:
    kind = "local"

    def __init__(self, root: str):
        self._root = Path(root).resolve()

    def _path(self, name: str) -> Path:
        path = (self._root / name).resolve()
        if self._root != path and self._root not in path.parents:  # never leave the blob folder
            raise BlobNotFound(name)
        return path

    def bootstrap(self) -> None:
        self._root.mkdir(parents=True, exist_ok=True)

    def put(self, name: str, data: bytes, content_type: str = "text/markdown") -> None:
        try:
            path = self._path(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        except OSError as exc:
            raise BlobUnavailable(str(exc)) from None

    def get(self, name: str) -> bytes:
        path = self._path(name)
        try:
            return path.read_bytes()
        except (FileNotFoundError, IsADirectoryError):
            raise BlobNotFound(name) from None
        except OSError as exc:
            raise BlobUnavailable(str(exc)) from None


class AzureBlobStore:
    """Azure Blob Storage container. `container` is an azure.storage.blob.ContainerClient (or any object with the
    same upload_blob / download_blob / create_container methods, which is how the tests fake it)."""

    kind = "azure"

    def __init__(self, container: Any):
        self._c = container

    @classmethod
    def connect(cls, connection_string: str | None, account_url: str | None, container: str) -> "AzureBlobStore":
        from azure.storage.blob import BlobServiceClient

        if connection_string:
            service = BlobServiceClient.from_connection_string(connection_string)
        elif account_url:
            from azure.identity import DefaultAzureCredential

            service = BlobServiceClient(account_url=account_url, credential=DefaultAzureCredential())
        else:
            raise ValueError("AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL is required")
        return cls(service.get_container_client(container))

    def bootstrap(self) -> None:
        from azure.core.exceptions import ResourceExistsError

        with suppress(ResourceExistsError):
            self._c.create_container()

    def put(self, name: str, data: bytes, content_type: str = "text/markdown") -> None:
        from azure.core.exceptions import AzureError
        from azure.storage.blob import ContentSettings

        try:
            self._c.upload_blob(
                name=name, data=data, overwrite=True, content_settings=ContentSettings(content_type=content_type)
            )
        except AzureError as exc:
            log.warning("blob upload failed: %s", type(exc).__name__)
            raise BlobUnavailable(type(exc).__name__) from None

    def get(self, name: str) -> bytes:
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        try:
            return self._c.download_blob(name).readall()
        except ResourceNotFoundError:
            raise BlobNotFound(name) from None
        except AzureError as exc:
            log.warning("blob download failed: %s", type(exc).__name__)
            raise BlobUnavailable(type(exc).__name__) from None
