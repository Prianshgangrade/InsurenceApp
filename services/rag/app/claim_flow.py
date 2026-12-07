"""Claim documents and the claim assessment, end to end (04 §6.9). The API handlers stay thin; everything that talks to
Policy, Blob Storage, the model and the store is orchestrated here. `state` is `app.state` of the running app."""

import hashlib
import logging
import uuid
from dataclasses import dataclass
from datetime import date
from typing import Any

from app.clients.security import report_incident
from app.deps import CurrentUser
from app.domain.analyzers import analyse_document, status_of
from app.domain.assessment import finalize_assessment
from app.domain.checklist import parse_checklist, verify_quotes, wording_signature
from app.domain.models import StoredChunk
from app.domain.screening import screen
from app.domain.timeutil import to_iso
from app.errors import ApiError
from app.repo.blobs import BlobUnavailable

log = logging.getLogger("rag")

PRODUCTS = ("AUTO", "HEALTH", "HOME")
FAILED_ERROR = "The assessment could not be completed. Please run it again."


@dataclass
class Checklist:
    status: str  # READY | NO_REQUIREMENTS | NO_WORDING
    refs: list[dict[str, Any]]  # the applicable document versions
    chunks: list[StoredChunk]  # all their chunks, in document order
    items: list[dict[str, Any]]  # RequiredDocument[]


def _ref(ref: dict[str, Any]) -> dict[str, Any]:
    return {k: ref[k] for k in ("doc_id", "title", "version", "effective_date")}


# ---- checklist ------------------------------------------------------------------------------------------------
def resolve_checklist(state: Any, product: str, claim_type: str, start_date: str, request_id: str) -> Checklist:
    """04 §6.9.1-6.9.2: the wording in force on the policy start date, then its required documents (cached)."""
    refs, chunks = state.store.applicable_wording(product, start_date)
    if not refs:
        return Checklist("NO_WORDING", [], [], [])
    signature = wording_signature(r["id"] for r in refs)
    items = state.store.get_checklist(product, claim_type, signature)
    if items is None:
        items = parse_checklist(chunks, claim_type)
        consulted_model = False
        if not items and state.assessor.name != "none":
            raw = state.assessor.derive_checklist(chunks, claim_type, request_id)  # 502/504 propagate
            items = verify_quotes(raw, [c.text for c in chunks])
            consulted_model = True
        if items or consulted_model:  # an empty result is only worth caching once the model has had its say
            state.store.put_checklist(product, claim_type, signature, items, to_iso(state.clock()))
    return Checklist("READY" if items else "NO_REQUIREMENTS", refs, chunks, items)


# ---- submissions ----------------------------------------------------------------------------------------------
def document_view(doc: dict[str, Any]) -> dict[str, Any]:
    keys = ("requirement_code", "filename", "content_type", "size_bytes", "status", "analysis", "uploaded_at")
    return {k: doc[k] for k in keys}


def submission_view(sub: dict[str, Any], docs: list[dict[str, Any]]) -> dict[str, Any]:
    """The ClaimSubmission of 02 §8.1."""
    by_code = {d["requirement_code"]: d for d in docs}
    return {
        "id": sub["id"],
        "owner_user_id": sub["owner_user_id"],
        "policy_id": sub["policy_id"],
        "claim_type": sub["claim_type"],
        "status": sub["status"],
        "claim_id": sub["claim_id"],
        "checklist_status": sub["checklist_status"],
        "wording": sub["wording"],
        "requirements": sub["requirements"],
        "documents": [document_view(by_code[r["code"]]) for r in sub["requirements"] if r["code"] in by_code],
        "complete": all(r["code"] in by_code for r in sub["requirements"]),
        "created_at": sub["created_at"],
    }


def load_submission(state: Any, submission_id: str, user: CurrentUser) -> dict[str, Any]:
    """404 when it does not exist or a CLIENT does not own it (never leak existence)."""
    sub = state.store.get_submission(submission_id)
    if sub is None or (user.role == "CLIENT" and sub["owner_user_id"] != user.id):
        raise ApiError(404, "NOT_FOUND", "Submission not found")
    return sub


def create_submission(state: Any, user_id: str, policy_id: str, claim_type: str, incident_date: str, rid: str):
    coverage = state.policy.coverage(policy_id, incident_date, rid)  # call J: 404 / 502 / 504 propagate
    if coverage.get("owner_user_id") != user_id:
        raise ApiError(404, "NOT_FOUND", "Policy not found")
    start, end = coverage.get("start_date"), coverage.get("end_date")
    if not coverage.get("covered") or not isinstance(start, str) or not isinstance(end, str):
        reason = coverage.get("reason")
        if reason == "INCIDENT_OUTSIDE_COVERAGE_PERIOD":
            raise ApiError(422, reason, "The incident date is outside the policy's coverage period")
        raise ApiError(422, "POLICY_NOT_ACTIVE", "The policy is not active")
    product = coverage["product_type"]
    if product not in PRODUCTS:
        raise ApiError(502, "UPSTREAM_UNAVAILABLE", "policy service is unavailable")
    checklist = resolve_checklist(state, product, claim_type, start, rid)
    sub = {
        "id": str(uuid.uuid4()),
        "owner_user_id": user_id,
        "policy_id": policy_id,
        "claim_type": claim_type,
        "incident_date": incident_date,
        "product_type": product,
        "policy_start_date": start,
        "policy_end_date": end,
        "status": "OPEN",
        "claim_id": None,
        "checklist_status": checklist.status,
        "wording": _ref(checklist.refs[0]) if checklist.refs else None,
        "requirements": checklist.items,
        "created_at": to_iso(state.clock()),
    }
    state.store.add_submission(sub)
    return submission_view(sub, [])


def store_upload(
    state: Any, user: CurrentUser, submission_id: str, code: str, filename: str, content_type: str, ext: str,
    data: bytes, rid: str,
) -> dict[str, Any]:  # fmt: skip
    """04 §6.9.3. Order of checks after the file itself is valid: 404 -> 409 -> blob -> analysis -> store."""
    sub = load_submission(state, submission_id, user)
    requirement = next((r for r in sub["requirements"] if r["code"] == code), None)
    if requirement is None:
        raise ApiError(404, "NOT_FOUND", "Unknown required document")
    if sub["status"] == "USED":
        raise ApiError(409, "SUBMISSION_ALREADY_USED", "A claim has already been filed with these documents")
    digest = hashlib.sha256(data).hexdigest()
    blob_name = f"claim-documents/{sub['id']}/{code}/{digest[:16]}.{ext}"
    try:
        state.blobs.put(blob_name, data, content_type)
    except BlobUnavailable:
        raise ApiError(502, "UPSTREAM_UNAVAILABLE", "blob storage is unavailable") from None
    analysis, excerpt, screening = analyse_document(
        state.analyzer,
        label=requirement["label"],
        description=requirement["description"],
        claim_type=sub["claim_type"],
        incident_date=sub["incident_date"],
        policy_start=sub["policy_start_date"],
        policy_end=sub["policy_end_date"],
        content_type=content_type,
        data=data,
        request_id=rid,
    )
    if screening.hit:  # 04 §6.9.3 / §6.10: the file is held for an officer and the attempt is reported (call L)
        report_incident(
            state.security,
            user_id=user.id,
            source="CLAIM_DOCUMENT",
            screening=screening,
            request_id=rid,
            submission_id=sub["id"],
            requirement_code=code,
        )
    state.store.save_claim_document(
        {
            "submission_id": sub["id"],
            "requirement_code": code,
            "filename": filename,
            "content_type": content_type,
            "size_bytes": len(data),
            "sha256": digest,
            "blob_name": blob_name,
            "status": "NEEDS_ATTENTION" if screening.hit else status_of(analysis),
            "analysis": analysis,
            "excerpt": excerpt,
            "uploaded_at": to_iso(state.clock()),
        }
    )
    return submission_view(sub, state.store.claim_documents(sub["id"]))


# ---- assessment -----------------------------------------------------------------------------------------------
def accept_assessment(state: Any, req: dict[str, Any]) -> None:
    """Validate the submission link, store the request as RUNNING and mark the submission used (04 §6.9.4)."""
    submission_id = req["submission_id"]
    if submission_id is not None:
        sub = state.store.get_submission(submission_id)
        if (
            sub is None
            or sub["owner_user_id"] != req["owner_user_id"]
            or sub["policy_id"] != req["policy_id"]
            or sub["claim_type"] != req["claim_type"]
            or (sub["status"] == "USED" and sub["claim_id"] != req["claim_id"])
        ):
            raise ApiError(422, "SUBMISSION_MISMATCH", "The submission does not match this claim")
    state.store.upsert_assessment(req, to_iso(state.clock()))
    if submission_id is not None:
        state.store.mark_submission_used(submission_id, req["claim_id"])


def _citation(chunk: StoredChunk) -> dict[str, Any]:
    return {
        "chunk_id": chunk.id,
        "doc_id": chunk.doc_id,
        "title": chunk.title,
        "version": chunk.version,
        "section": chunk.section,
    }


def _days_between(first: str, second: str) -> int | None:
    try:
        return (date.fromisoformat(second) - date.fromisoformat(first)).days
    except ValueError:
        return None


_ANALYSIS_FACTS = ("detected_type", "document_date", "total_amount_inr", "summary", "issues")


def _document_facts(doc: dict[str, Any], labels: dict[str, str]) -> dict[str, Any]:
    """What the model may read about one document: the analysis and a short redacted excerpt, never the file."""
    return {
        "requirement": labels.get(doc["requirement_code"]),
        "status": doc["status"],
        **{k: doc["analysis"].get(k) for k in _ANALYSIS_FACTS},
        "excerpt": doc["excerpt"][:800],
    }


def run_assessment(state: Any, claim_id: str, rid: str) -> None:
    """Background job: RUNNING -> READY | FAILED. Any failure ends as FAILED with a generic message (no content)."""
    store = state.store
    row = store.get_assessment(claim_id)
    if row is None:
        return
    req = row["request"]
    try:
        coverage = state.policy.coverage(req["policy_id"], req["incident_date"], rid)  # call J
        start = coverage.get("start_date")
        if not isinstance(start, str):
            raise ValueError("the policy has no start date")
        checklist = resolve_checklist(state, coverage["product_type"], req["claim_type"], start, rid)
        docs = store.claim_documents(req["submission_id"]) if req["submission_id"] else []
        by_code = {d["requirement_code"]: d for d in docs}
        labels = {r["code"]: r["label"] for r in checklist.items}
        facts = {
            "claim": {
                "claim_type": req["claim_type"],
                "incident_date": req["incident_date"],
                "filed_on": row["created_at"][:10],
                "days_from_incident_to_filing": _days_between(req["incident_date"], row["created_at"][:10]),
                "claimed_amount_inr": req["claimed_amount_inr"],
                "description": req["description"],
            },
            "policy": {
                "product_type": coverage["product_type"],
                "start_date": start,
                "end_date": coverage.get("end_date"),
                "coverage_amount_inr": coverage.get("coverage_amount_inr"),
                "deductible_inr": coverage.get("deductible_inr"),
            },
            "required_documents": [{"label": r["label"], "provided": r["code"] in by_code} for r in checklist.items],
            "documents": [_document_facts(d, labels) for d in docs],
        }
        # 04 §6.9.4 / §6.10: the description is screened before any model call; a hit holds the claim for an officer.
        # req["description"] was redacted when the request was accepted, so the snippet never holds the original text.
        screening = screen(req["description"])
        if screening.hit:
            report_incident(
                state.security,
                user_id=req["owner_user_id"],
                source="CLAIM_DESCRIPTION",
                screening=screening,
                request_id=rid,
                claim_id=claim_id,
            )
        model = None
        if not screening.hit and checklist.chunks and state.assessor.name != "none":
            model = state.assessor.assess(facts, checklist.chunks, rid)
        result = finalize_assessment(
            checklist_status=checklist.status,
            requirements=checklist.items,
            documents=docs,
            citations={c.id: _citation(c) for c in checklist.chunks},
            wording={**_ref(checklist.refs[0]), "as_of": start} if checklist.refs else None,
            model=model,
            assessor=state.assessor.name,
            claimed_amount_inr=req["claimed_amount_inr"],
            max_payable_inr=req["max_payable_inr"],
            injection=screening.hit,
        )
    except Exception as exc:  # generic on purpose: nothing about the claim or its documents may leak into logs
        log.warning("request_id=%s assessment of claim %s failed: %s", rid, claim_id, type(exc).__name__)
        store.finish_assessment(claim_id, "FAILED", None, FAILED_ERROR, to_iso(state.clock()))
        return
    store.finish_assessment(claim_id, "READY", result, None, to_iso(state.clock()))
    state.notify.emit(assessed_event(claim_id, result), rid)  # best-effort (01 §5)


def assessed_event(claim_id: str, result: dict[str, Any]) -> dict[str, Any]:
    """CLAIM_ASSESSED (02 §7, 04 §6.9.5): no document text, no PII, no notification (the verdict is admin-only)."""
    return {
        "event_type": "CLAIM_ASSESSED",
        "actor_user_id": None,
        "actor_role": "SYSTEM",
        "entity_type": "CLAIM",
        "entity_id": claim_id,
        "summary": "Claim assessed by the assistant",
        "data": {
            "verdict": result["verdict"],
            "assessor": result["assessor"],
            "wording_version": result["wording"]["version"] if result["wording"] else None,
            "warnings": [w["code"] for w in result["warnings"]],
            "missing_documents": sum(1 for f in result["document_findings"] if not f["present"]),
        },
        "recipient_user_id": None,
        "notification": None,
    }


def assessment_view(row: dict[str, Any], default_assessor: str) -> dict[str, Any]:
    """The ClaimAssessment of 02 §8.1 (RUNNING / FAILED rows carry no verdict yet)."""
    req, res = row["request"], row["result"] or {}
    return {
        "claim_id": row["claim_id"],
        "submission_id": row["submission_id"],
        "policy_id": row["policy_id"],
        "state": row["state"],
        "verdict": res.get("verdict"),
        "summary": res.get("summary"),
        "reasons": res.get("reasons", []),
        "document_findings": res.get("document_findings", []),
        "warnings": res.get("warnings", []),
        "wording": res.get("wording"),
        "claimed_amount_inr": req["claimed_amount_inr"],
        "documented_amount_inr": res.get("documented_amount_inr"),
        "max_payable_inr": req["max_payable_inr"],
        "assessor": res.get("assessor", default_assessor),
        "error": row["error"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
