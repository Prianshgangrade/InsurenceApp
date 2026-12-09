"""AGT-003: the pure parts of 04 §10.3-§10.4: display numbers, ₹ formatting, projections (no ids, no description),
fact collection, the fact guard and the renderer."""

from app.domain.facts import (
    ToolResult,
    collect_facts,
    display_number,
    guard,
    inr,
    mentioned_references,
    project_claim,
    refs_of,
    render,
)
from tests.conftest import ALICE_ID, CLM_A, POL_A, claim


def _claims_result() -> ToolResult:
    raw = claim(CLM_A, ALICE_ID, POL_A, approved_amount_inr=35_000, rejection_reason="<b>no</b>")
    return ToolResult("list_my_claims", {}, {"claims": [project_claim(raw)]}, refs_of("CLAIM", raw))


def test_AGT_003_numbers_and_rupees():
    assert display_number("CLM", CLM_A) == "CLM-C1C1C1C1"
    assert [inr(v) for v in (0, 999, 1000, 45_000, 500_000, 12_345_678)] == [
        "₹0", "₹999", "₹1,000", "₹45,000", "₹5,00,000", "₹1,23,45,678"]  # fmt: skip


def test_AGT_003_projection_has_numbers_not_ids_and_no_client_text():
    data = _claims_result().data["claims"][0]
    flat = str(data)
    assert CLM_A not in flat and POL_A not in flat and "description" not in data
    assert data["number"] == "CLM-C1C1C1C1" and data["policy_number"] == "POL-A1A1A1A1"
    assert data["rejection_reason"] == "‹b›no‹/b›"  # neutralised
    assert data["status_history"] == [{"status": "SUBMITTED", "date": "2026-12-03"},
                                      {"status": "UNDER_REVIEW", "date": "2026-12-04"}]  # fmt: skip


def test_AGT_003_guard():
    facts = collect_facts([_claims_result()])
    ok = "Claim CLM-C1C1C1C1 (policy POL-A1A1A1A1) is under review since 2026-12-04; you claimed ₹45,000."
    assert guard(ok, facts) == (ok, True)
    assert guard("Approved: Rs. 35,000 for clm-c1c1c1c1.", facts)[1]
    for bad in (
        "Claim CLM-DEADBEEF is approved.",  # unknown number
        "You will get ₹50,000.",  # amount not in the results
        "It was paid on 2026-12-09.",  # date not in the results
        "x" * 2001,
    ):
        assert guard(bad, facts)[1] is False, bad
    swapped, passed = guard(f"See {CLM_A} and 11111111-2222-4333-8444-555555555555 please", facts)
    assert passed and swapped == "See CLM-C1C1C1C1 and please"
    assert guard("I can help with your claims.", collect_facts([]))[1]
    assert not guard("Your claim CLM-C1C1C1C1 is fine", collect_facts([]))[1]


def test_AGT_003_references_and_render():
    result = _claims_result()
    facts = collect_facts([result])
    refs = mentioned_references("POL-A1A1A1A1 then CLM-C1C1C1C1 then POL-A1A1A1A1", facts)
    assert refs == [{"kind": "POLICY", "id": POL_A, "number": "POL-A1A1A1A1"},
                    {"kind": "CLAIM", "id": CLM_A, "number": "CLM-C1C1C1C1"}]  # fmt: skip
    status, text = render([result])
    assert status == "ANSWERED" and text.startswith("Your claims (1):")
    assert "CLM-C1C1C1C1 — UNDER_REVIEW — ACCIDENT — claimed ₹45,000, approved ₹35,000" in text
    assert guard(text, facts)[1]  # the renderer never fails the guard
    assert render([])[0] == "CANNOT_HELP"
    nf = ToolResult("get_claim", {"number": "CLM-00000000"}, {"error": "not_found"})
    assert render([nf])[1] == "I could not find CLM-00000000 among your records."
    esc = ToolResult("ask_policy_documents", {}, {"status": "ESCALATED", "answer": None, "sources": []})
    assert render([esc])[0] == "CANNOT_HELP"
