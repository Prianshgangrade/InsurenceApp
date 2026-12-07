"""Claim assessment guards (04 §6.9.4). Pure: what the model said + what we know -> the stored recommendation.

The model only *recommends*; this function is what makes the recommendation safe to show: clauses must be real,
an ELIGIBLE verdict cannot survive missing or doubtful documents, and money is never computed here (max_payable_inr
arrives from Claims)."""

from typing import Any

from app.domain.redact import redact

VERDICTS = ("ELIGIBLE", "NOT_ELIGIBLE", "NEEDS_REVIEW")
INJECTION_SUMMARY = "Held for review: the claim description looks like an attempt to instruct the AI system."
INJECTION_MESSAGE = "The claim description looks like an attempt to instruct the AI system."
WARNING_ORDER = (
    "INJECTION_SUSPECTED",
    "NO_WORDING",
    "NO_MODEL",
    "NO_REQUIRED_DOCUMENTS",
    "MISSING_DOCUMENTS",
    "DOCUMENT_NEEDS_ATTENTION",
    "AMOUNT_NOT_SUPPORTED",
    "CITATION_UNVERIFIED",
)


def _clip(value: Any, limit: int) -> str | None:
    """Model text is clamped and PII-redacted once more before it is stored (04 §6.9.6)."""
    if not isinstance(value, str):
        return None
    cleaned = redact(" ".join(value.split()))[0][:limit].strip()
    return cleaned or None


def _verified_reasons(raw: Any, citations: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Guard 1: a clause id that was not supplied to the model is dropped; a reason with no clause left is dropped."""
    reasons: list[dict[str, Any]] = []
    if not isinstance(raw, list):
        return reasons
    for item in raw:
        if not isinstance(item, dict):
            continue
        finding = _clip(item.get("finding"), 500)
        ids = item.get("clause_ids")
        clauses: list[dict[str, Any]] = []
        for chunk_id in ids if isinstance(ids, list) else []:
            if isinstance(chunk_id, str) and chunk_id in citations and citations[chunk_id] not in clauses:
                clauses.append(citations[chunk_id])
        if finding and clauses:
            reasons.append({"finding": finding, "clauses": clauses})
    return reasons


def _is_documents_clause(clause: dict[str, Any]) -> bool:
    return "documents required" in str(clause.get("section", "")).lower()


def _document_findings(
    requirements: list[dict[str, Any]], documents: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    by_code = {d["requirement_code"]: d for d in documents}
    findings: list[dict[str, Any]] = []
    missing: list[str] = []
    attention: list[str] = []
    for req in requirements:
        doc = by_code.get(req["code"])
        base = {"requirement_code": req["code"], "label": req["label"]}
        if doc is None:
            missing.append(req["label"])
            findings.append({**base, "present": False, "status": None, "finding": "Not provided."})
            continue
        analysis = doc["analysis"]
        if doc["status"] == "NEEDS_ATTENTION":
            attention.append(req["label"])
            finding = "; ".join(analysis.get("issues") or []) or "Needs attention."
        else:
            finding = analysis.get("summary") or "Document accepted."
        findings.append({**base, "present": True, "status": doc["status"], "finding": finding})
    return findings, missing, attention


def finalize_assessment(
    *,
    checklist_status: str,
    requirements: list[dict[str, Any]],
    documents: list[dict[str, Any]],
    citations: dict[str, dict[str, Any]],
    wording: dict[str, Any] | None,
    model: dict[str, Any] | None,
    assessor: str,
    claimed_amount_inr: int,
    max_payable_inr: int,
    injection: bool = False,
) -> dict[str, Any]:
    """`citations` = chunk id -> Citation for exactly the chunks the model was given; `model` = its parsed JSON, or
    None when it was not called (no wording / no model / injection). `injection` = the claim description tripped the
    screen (04 §6.10): the verdict is NEEDS_REVIEW with warning INJECTION_SUSPECTED, whatever `model` holds."""
    findings, missing, attention = _document_findings(requirements, documents)
    codes: dict[str, str] = {}
    verdict = "NEEDS_REVIEW"
    summary: str | None = None
    reasons: list[dict[str, Any]] = []

    if wording is None:  # guard 5: no wording in force when the policy started
        codes["NO_WORDING"] = "No policy wording was in force when the policy started."
        summary = "No policy wording applies to this policy; an officer must review this claim."
    if assessor == "none":  # guard 6
        codes["NO_MODEL"] = "No assessment model is configured."
        summary = summary or "No assessment model is configured; an officer must review this claim."
    if checklist_status == "NO_REQUIREMENTS":
        codes["NO_REQUIRED_DOCUMENTS"] = "The policy wording lists no required documents."
    if missing:
        codes["MISSING_DOCUMENTS"] = "Missing required documents: " + ", ".join(missing) + "."
    if attention:
        codes["DOCUMENT_NEEDS_ATTENTION"] = "Documents that need attention: " + ", ".join(attention) + "."

    if injection:  # 04 §6.9.4: the model was not called; the officer decides
        codes["INJECTION_SUSPECTED"] = INJECTION_MESSAGE
        summary = INJECTION_SUMMARY
    elif model is not None and wording is not None:
        verdict, summary, reasons = _apply_model(model, citations, bool(missing or attention), codes)

    documented = _documented_total(documents)
    if documented is not None and documented < claimed_amount_inr:  # guard 4: a warning only
        codes["AMOUNT_NOT_SUPPORTED"] = f"Claimed Rs {claimed_amount_inr} but the documents support Rs {documented}."

    return {
        "verdict": verdict,
        "summary": summary,
        "reasons": reasons,
        "document_findings": findings,
        "warnings": [{"code": c, "message": codes[c]} for c in WARNING_ORDER if c in codes],
        "wording": wording,
        "claimed_amount_inr": claimed_amount_inr,
        "documented_amount_inr": documented,
        "max_payable_inr": max_payable_inr,
        "assessor": assessor,
    }


def _apply_model(
    model: dict[str, Any], citations: dict[str, dict[str, Any]], docs_doubtful: bool, codes: dict[str, str]
) -> tuple[str, str | None, list[dict[str, Any]]]:
    """Guards 1-3 on the model's output. May add CITATION_UNVERIFIED to `codes`."""
    raw_verdict = model.get("verdict")
    verdict = raw_verdict if raw_verdict in VERDICTS else "NEEDS_REVIEW"
    reasons = _verified_reasons(model.get("reasons"), citations)  # guard 1
    summary = _clip(model.get("summary"), 600)
    if verdict == "NOT_ELIGIBLE" and reasons:  # guard 1b: document problems are warnings, not grounds of ineligibility
        kept = [r for r in reasons if not all(_is_documents_clause(c) for c in r["clauses"])]
        if not kept:
            return (
                "NEEDS_REVIEW",
                "Held for review: the only grounds given concern the required documents, which are shown as warnings.",
                [],
            )
        reasons = kept
    if verdict != "NEEDS_REVIEW" and not reasons:  # guard 2
        codes["CITATION_UNVERIFIED"] = "The recommendation could not be tied to clauses of the policy wording."
        return "NEEDS_REVIEW", "The recommendation could not be tied to wording clauses; an officer must review.", []
    if verdict == "ELIGIBLE" and docs_doubtful:  # guard 3 (NOT_ELIGIBLE is kept)
        return (
            "NEEDS_REVIEW",
            f"{summary or ''} Held for review: documents are missing or need attention.".strip(),
            reasons,
        )
    return verdict, summary, reasons


def _documented_total(documents: list[dict[str, Any]]) -> int | None:
    totals = [d["analysis"]["total_amount_inr"] for d in documents if d["analysis"].get("total_amount_inr") is not None]
    return sum(totals) if totals else None
