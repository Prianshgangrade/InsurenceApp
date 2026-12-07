"""Shared helpers for the claim-documents tests (RAG-017..026): PDFs, a fake analyzer / assessor, a Foundry mock and the
small API helpers that walk the flow (start a submission, upload, ask for an assessment)."""

import json
from collections.abc import Callable
from typing import Any

import httpx

from app.clients.foundry import FoundryHttp
from app.domain.analyzers import AnalysisInput
from app.domain.models import StoredChunk
from tests.conftest import ALICE, ALICE_ID, CLAIM_ID, INTERNAL, POLICY_ID, Env

AUTO_ACCIDENT_DOCS = {  # requirement code -> text of a PDF that satisfies it (seed wording, 04 §6.9.2)
    "photo-id-of-the-policy-holder": "Government photo ID of the policy holder issued in India",
    "vehicle-registration-certificate-rc": "Vehicle registration certificate RC of the insured vehicle",
    "photos-of-the-damage": "Photos of the damage to the front bumper of the vehicle",
    "repair-estimate-garage-letterhead": "Garage repair estimate on letterhead total Rs 45,000 dated 2026-11-30",
    "driving-licence": "Driving licence of the driver valid until 2030-01-01",
}


def make_pdf(text: str) -> bytes:
    """A minimal one-page PDF with real text content and a correct xref table (no parentheses in `text`)."""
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


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64  # enough to be recognised by its magic bytes


class FakeAnalyzer:
    """Always answers the same analysis (or raises)."""

    name = "fake"

    def __init__(self, result: dict[str, Any] | None = None, error: Exception | None = None):
        self.result = result or {
            "readable": True,
            "detected_type": "document",
            "matches_requirement": True,
            "document_date": "2026-12-01",
            "total_amount_inr": None,
            "summary": "Looks right.",
            "issues": [],
        }
        self.error = error
        self.inputs: list[AnalysisInput] = []

    def analyze(self, item: AnalysisInput, request_id: str) -> dict[str, Any]:
        self.inputs.append(item)
        if self.error:
            raise self.error
        return self.result


class FakeAssessor:
    """Stands in for the claims model. `verdict` is a dict, or a callable (facts, chunks) -> dict."""

    name = "foundry"

    def __init__(
        self,
        verdict: dict[str, Any] | Callable[[dict[str, Any], list[StoredChunk]], dict[str, Any]] | None = None,
        checklist: list[dict[str, Any]] | None = None,
        error: Exception | None = None,
    ):
        self.verdict = verdict
        self.checklist = checklist or []
        self.error = error
        self.checklist_calls = 0
        self.assess_calls: list[tuple[dict[str, Any], list[StoredChunk]]] = []
        self.probe: Callable[[], Any] | None = None  # called inside assess(); its value is kept in `probed`
        self.probed: Any = None

    def derive_checklist(self, chunks: list[StoredChunk], claim_type: str, request_id: str) -> list[dict[str, Any]]:
        self.checklist_calls += 1
        if self.error:
            raise self.error
        return self.checklist

    def assess(self, facts: dict[str, Any], chunks: list[StoredChunk], request_id: str) -> dict[str, Any]:
        self.assess_calls.append((facts, chunks))
        if self.probe:
            self.probed = self.probe()
        if self.error:
            raise self.error
        if callable(self.verdict):
            return self.verdict(facts, chunks)
        return self.verdict or {"verdict": "NEEDS_REVIEW", "summary": "Needs a look.", "reasons": []}


def cites_first_chunk(verdict: str, finding: str = "The wording covers this claim.") -> Callable[..., dict[str, Any]]:
    """A FakeAssessor verdict that cites the first wording chunk it was given."""

    def build(facts: dict[str, Any], chunks: list[StoredChunk]) -> dict[str, Any]:
        return {
            "verdict": verdict,
            "summary": "Recommendation for the officer.",
            "reasons": [{"finding": finding, "clause_ids": [chunks[0].id]}],
        }

    return build


class FakeFoundry:
    """httpx MockTransport handler for the Foundry chat API; records every request body. `reply` decides the answer."""

    def __init__(self, reply: Callable[[dict[str, Any]], Any] | None = None, down: bool = False):
        self.requests: list[dict[str, Any]] = []
        self.reply = reply
        self.down = down

    def http(self) -> FoundryHttp:
        return FoundryHttp("https://foundry.test/openai/v1", "test-key", transport=httpx.MockTransport(self.handler))

    def handler(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("foundry is down")
        body = json.loads(request.content)
        self.requests.append(body)
        content = self.reply(body) if self.reply else {}
        text = content if isinstance(content, str) else json.dumps(content)
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}]})

    def everything(self) -> str:
        return json.dumps(self.requests)


# ---- flow helpers ---------------------------------------------------------------------------------------------
def start_submission(
    env: Env,
    claim_type: str = "ACCIDENT",
    policy_id: str = POLICY_ID,
    headers: dict[str, str] = ALICE,
    incident_date: str = "2026-12-01",
) -> dict[str, Any]:
    response = env.client.post(
        "/rag/claim-submissions",
        json={"policy_id": policy_id, "claim_type": claim_type, "incident_date": incident_date},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()


def upload(
    env: Env,
    submission_id: str,
    code: str,
    data: bytes,
    filename: str | None = "document.pdf",
    content_type: str = "application/pdf",
    headers: dict[str, str] = ALICE,
) -> httpx.Response:
    url = f"/rag/claim-submissions/{submission_id}/documents/{code}"
    return env.client.put(
        url, params={"filename": filename} if filename is not None else None, content=data,
        headers={**headers, "Content-Type": content_type},
    )  # fmt: skip


def upload_all(env: Env, submission_id: str, docs: dict[str, str] | None = None) -> dict[str, Any]:
    view: dict[str, Any] = {}
    for code, text in (docs or AUTO_ACCIDENT_DOCS).items():
        response = upload(env, submission_id, code, make_pdf(text))
        assert response.status_code == 200, response.text
        view = response.json()
    return view


def assessment_request(submission_id: str | None, **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "claim_id": CLAIM_ID,
        "owner_user_id": ALICE_ID,
        "policy_id": POLICY_ID,
        "submission_id": submission_id,
        "claim_type": "ACCIDENT",
        "incident_date": "2026-12-01",
        "description": "My car hit a divider on the highway.",
        "claimed_amount_inr": 60000,
        "max_payable_inr": 50000,
    }
    body.update(overrides)
    return body


def request_assessment(env: Env, body: dict[str, Any]) -> httpx.Response:
    return env.client.post("/internal/claim-assessments", json=body, headers=INTERNAL)
