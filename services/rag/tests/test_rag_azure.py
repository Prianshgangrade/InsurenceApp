"""RAG-013 (Azure Blob Storage) and RAG-014 (Foundry embeddings). Azure itself is faked at its edge: a stand-in for the
SDK's ContainerClient, and an httpx MockTransport for Foundry. No credentials or network are used."""

import json
from collections.abc import Callable

import httpx
import pytest
from azure.core.exceptions import ResourceNotFoundError, ServiceRequestError

from app.clients.foundry import FoundryHttp
from app.config import Settings
from app.domain.embedders import FoundryEmbedder, HashEmbedder
from app.main import build_blob_store, build_embedder
from app.reindex import reindex
from app.repo.blobs import AzureBlobStore, BlobNotFound, LocalBlobStore
from app.seed import seed
from tests.conftest import ADMIN, ALICE, Env, ask, doc_body, ingest

QUESTION = "How many days do I have to report an incident?"


class FakeContainer:
    """Same surface as azure.storage.blob.ContainerClient for what AzureBlobStore uses."""

    def __init__(self):
        self.blobs: dict[str, bytes] = {}
        self.uploads: list[dict] = []
        self.down = False

    def create_container(self):
        pass

    def upload_blob(self, name, data, overwrite, content_settings):
        if self.down:
            raise ServiceRequestError("connection refused")
        self.uploads.append({"name": name, "overwrite": overwrite, "content_type": content_settings.content_type})
        self.blobs[name] = bytes(data)

    def download_blob(self, name):
        if self.down:
            raise ServiceRequestError("connection refused")
        if name not in self.blobs:
            raise ResourceNotFoundError("BlobNotFound")
        return _Download(self.blobs[name])


class _Download:
    def __init__(self, data: bytes):
        self._data = data

    def readall(self) -> bytes:
        return self._data


def make_pdf(text: str) -> bytes:
    """A minimal one-page PDF with real text content and a correct xref table."""
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref_at = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n".encode()
    return bytes(out)


def test_RAG_013_documents_live_in_blob_storage(make_env: Callable[..., Env], tmp_path):
    container = FakeContainer()
    env = make_env(blobs=AzureBlobStore(container))

    # inline content is saved as a blob and the name is returned on the document
    created = ingest(env, content="# W\n\n## 5. Claims\nReport an incident within 15 days of the loss.")
    expected = f"documents/{created['doc_id']}/v1.md"
    assert created["blob_name"] == expected
    assert container.blobs[expected].decode().endswith("within 15 days of the loss.")
    assert container.uploads[0] == {"name": expected, "overwrite": True, "content_type": "text/markdown"}
    assert env.client.get("/rag/documents", headers=ADMIN).json()["items"][0]["blob_name"] == expected

    # a PDF and a markdown file uploaded to the container are ingested by name
    container.blobs["uploads/health wording.pdf"] = make_pdf("Pre-existing conditions are covered after 24 months")
    container.blobs["uploads/notes.md"] = b"# Notes\n\n## 1. Cover\nHospital stays are covered for members."
    pdf = env.client.post(
        "/rag/documents",
        json=doc_body(title="Health PDF", content=None, blob_name="uploads/health wording.pdf"),
        headers=ADMIN,
    )
    assert (
        pdf.status_code == 201
        and pdf.json()["blob_name"] == "uploads/health wording.pdf"
        and pdf.json()["chunk_count"] >= 1
    )
    assert "uploads/health wording.pdf" not in [u["name"] for u in container.uploads]  # already there: not re-uploaded
    md = env.client.post(
        "/rag/documents", json=doc_body(title="Notes", content=None, blob_name="uploads/notes.md"), headers=ADMIN
    )
    assert md.status_code == 201
    answer = ask(env, "Are pre-existing conditions covered after 24 months?", headers=ALICE)
    assert answer["status"] == "ANSWERED" and "24 months" in answer["answer"]  # answered from the PDF's text

    # validation: neither/both, missing, unsafe, unreadable
    def invalid(**overrides) -> str:
        response = env.client.post("/rag/documents", json=doc_body(**overrides), headers=ADMIN)
        assert response.status_code == 422, response.text
        return response.json()["error"]["details"][0]["field"]

    assert invalid(content=None) == "content"  # neither
    assert invalid(blob_name="uploads/notes.md") == "content"  # both
    assert invalid(content=None, blob_name="uploads/missing.md") == "blob_name"
    assert invalid(content=None, blob_name="../secrets.md") == "blob_name"
    container.blobs["uploads/binary.bin"] = b"\xff\xfe\x00\x01"
    container.blobs["uploads/broken.pdf"] = b"%PDF-1.4 this is not a pdf"
    assert invalid(content=None, blob_name="uploads/binary.bin") == "blob_name"
    assert invalid(content=None, blob_name="uploads/broken.pdf") == "blob_name"

    # Azure down: 502, nothing indexed
    container.down = True
    for body in (doc_body(), doc_body(content=None, blob_name="uploads/notes.md", version=2)):
        down = env.client.post("/rag/documents", json=body, headers=ADMIN)
        assert down.status_code == 502 and down.json()["error"]["code"] == "UPSTREAM_UNAVAILABLE"
    assert env.client.get("/rag/documents", headers=ADMIN).json()["total"] == 3

    # configuration picks the store; the local fallback cannot escape its folder
    assert build_blob_store(Settings(internal_api_key="k", rag_local_blob_dir=str(tmp_path / "b"))).kind == "local"
    fake_connection = (
        "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=ZmFrZQ==;EndpointSuffix=core.windows.net"
    )
    assert (
        build_blob_store(Settings(internal_api_key="k", azure_storage_connection_string=fake_connection)).kind
        == "azure"
    )
    local = LocalBlobStore(str(tmp_path / "root"))
    local.bootstrap()
    local.put("a/b.md", b"x")
    assert local.get("a/b.md") == b"x"
    with pytest.raises(BlobNotFound):
        local.get("../outside.md")


def test_RAG_014_foundry_embeddings_with_local_fallback(make_env: Callable[..., Env]):
    calls: list[dict] = []
    state: dict = {}

    def fake_vector(text: str) -> list[float]:  # 4-d "embedding": presence of four topics
        t = text.lower()
        return [float(k in t) + 0.01 for k in ("incident", "waiting", "cancel", "deductible")]

    def foundry(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append({"path": request.url.path, "key": request.headers["api-key"], "body": body})
        if "raise" in state:
            raise state["raise"]
        if "status" in state:
            return httpx.Response(state["status"], json={})
        rows = [{"index": i, "embedding": fake_vector(t)} for i, t in enumerate(body["input"])]
        if state.get("short"):
            rows = rows[:-1]
        return httpx.Response(200, json={"data": list(reversed(rows))})  # out of order on purpose

    embedder = FoundryEmbedder(
        FoundryHttp("https://r.openai.azure.com/openai/v1", "k-1", httpx.MockTransport(foundry)), "emb-deploy"
    )
    assert embedder.name == "foundry:emb-deploy"

    # local fallback first: the hashing stand-in, 256 dimensions
    local = make_env()
    seed(local.store, local.blobs)
    assert {len(c.vector) for c in local.store.scoped_chunks(_admin_scope())} == {256}

    # same database, now served by Foundry embeddings: old chunks still match (BM25), nothing crashes
    env = make_env(embedder=embedder)
    assert ask(env, QUESTION)["status"] == "ANSWERED"
    assert calls[-1]["path"] == "/openai/v1/embeddings" and calls[-1]["key"] == "k-1"
    assert calls[-1]["body"] == {"model": "emb-deploy", "input": [QUESTION]}

    # re-embedding converts every stored chunk (unit length, in the right order) and records the model
    n = reindex(env.store, embedder)
    vectors = [c.vector for c in env.store.scoped_chunks(_admin_scope())]
    assert n == len(env.store.chunk_texts()) > len(vectors)  # superseded versions are re-embedded too
    assert {len(v) for v in vectors} == {4}
    assert all(abs(sum(x * x for x in v) - 1.0) < 1e-9 for v in vectors)
    assert max(len(c["body"]["input"]) for c in calls) <= 16  # batched
    assert ask(env, QUESTION)["status"] == "ANSWERED"

    # new documents are embedded on the way in (many chunks -> several batches)
    before = len(calls)
    long_body = "\n\n".join(f"## {i}. Part {i}\n" + "incident waiting " * 10 for i in range(40))
    created = ingest(env, title="Long wording", content="# Long\n\n" + long_body)
    assert created["chunk_count"] > 16 and len(calls) - before == -(-created["chunk_count"] // 16)

    # failures map to 502/504 and nothing is stored
    total = env.client.get("/rag/documents", headers=ADMIN).json()["total"]
    for failure, status, code in (
        ({"status": 500}, 502, "UPSTREAM_UNAVAILABLE"),
        ({"raise": httpx.ReadTimeout("slow")}, 504, "UPSTREAM_TIMEOUT"),
        ({"short": True}, 502, "UPSTREAM_UNAVAILABLE"),
    ):
        state.clear()
        state.update(failure)
        r = env.client.post("/rag/documents", json=doc_body(title="Fails", version=1), headers=ADMIN)
        assert (r.status_code, r.json()["error"]["code"]) == (status, code)
        q = env.client.post("/rag/query", json={"question": QUESTION}, headers=ALICE)
        assert (q.status_code, q.json()["error"]["code"]) == (status, code)
    assert env.client.get("/rag/documents", headers=ADMIN).json()["total"] == total

    # selection from configuration
    settings = {
        "internal_api_key": "k",
        "foundry_endpoint": "https://r.openai.azure.com/openai/v1",
        "foundry_api_key": "x",
    }
    assert build_embedder(Settings(**settings, foundry_embedding_deployment="emb")).name == "foundry:emb"
    assert isinstance(build_embedder(Settings(**settings)), HashEmbedder)


def _admin_scope():
    from app.domain.models import Scope
    from tests.conftest import ADMIN_ID

    return Scope("ADMIN", ADMIN_ID, "2026-12-02", None)
