"""RAG-018: the required-documents checklist (04 §6.9.2): extractive parse, de-duplication, model fallback with quote
verification, cache, NO_REQUIREMENTS / NO_WORDING."""

from app.domain.checklist import MAX_ITEMS, parse_checklist, slugify, verify_quotes
from app.domain.ingest import DocumentTags, build_chunks
from tests.cd_support import FakeAssessor, start_submission
from tests.conftest import HOME_POLICY_ID, ingest

WORDING = """# Test Wording

## 1. Cover
We cover accidents.

## 5A. Documents required for a claim
### All claims
- Photo ID: a government ID
- **Policy schedule**: the schedule we sent you

### Accident
- Photos of the damage: clear photos
- photo id: duplicate of the first item, in lower case

### Theft
- FIR copy: the police report

### Something else
- Unrelated form: not for any claim type
"""
PROSE = "# W\n\n## Claims\nSend us your driving licence and a repair estimate when you claim.\n"
MODEL_ITEMS = [
    {"label": "Driving licence", "description": None, "quote": "Send us your driving licence"},
    {"label": "Medical report", "description": None, "quote": "a medical report signed by a doctor"},  # invented
    {"label": "Repair estimate", "quote": "SEND us your   driving licence and a repair estimate"},
    "not even a dict",
]


def _chunks(content: str):
    tags = DocumentTags(
        id="d1", doc_id="doc", doc_type="POLICY_CLAUSE", title="Test Wording", policy_plan_id="AUTO",
        version=1, effective_date="2025-01-01", visibility_role="PUBLIC", owner_user_id=None,
    )  # fmt: skip
    return build_chunks(tags, content)


def _codes(env):
    return [r["code"] for r in start_submission(env)["requirements"]]


def test_RAG_018_the_checklist_is_parsed_from_the_wording_sections():
    chunks = _chunks(WORDING)
    codes = lambda claim_type: [i["code"] for i in parse_checklist(chunks, claim_type)]  # noqa: E731
    assert codes("ACCIDENT") == ["photo-id", "policy-schedule", "photos-of-the-damage"]  # All claims first, deduped
    assert codes("THEFT") == ["photo-id", "policy-schedule", "fir-copy"]
    assert codes("MEDICAL") == ["photo-id", "policy-schedule"]  # no MEDICAL section: only "All claims"
    assert parse_checklist(chunks, "ACCIDENT")[0] == {
        "code": "photo-id",
        "label": "Photo ID",
        "description": "a government ID",
    }
    assert slugify("Repair estimate (garage letterhead)") == "repair-estimate-garage-letterhead"

    flat = "# W\n\n## Documents required\n- One document: the only one\n"  # bullets straight under the heading
    assert [i["label"] for i in parse_checklist(_chunks(flat), "OTHER")] == ["One document"]
    many = "# W\n\n## Documents required\n" + "".join(f"- Document number {n}: x\n" for n in range(20))
    assert len(parse_checklist(_chunks(many), "OTHER")) == MAX_ITEMS


def test_RAG_018_model_items_must_quote_the_wording():
    prose = [c.text for c in _chunks(PROSE)]
    assert [i["code"] for i in verify_quotes(MODEL_ITEMS, prose)] == ["driving-licence", "repair-estimate"]
    assert verify_quotes("nonsense", prose) == []


def test_RAG_018_prose_wording_uses_the_model_once_then_the_cache(make_env):
    env = make_env(assessor=FakeAssessor(checklist=MODEL_ITEMS))
    ingest(env, title="Auto prose", policy_plan_id="AUTO", effective_date="2025-01-01", content=PROSE)
    sub = start_submission(env)
    assert sub["checklist_status"] == "READY"
    assert [r["code"] for r in sub["requirements"]] == [
        "driving-licence",
        "repair-estimate",
    ]  # the invented one is gone
    start_submission(env)
    assert env.client.app.state.assessor.checklist_calls == 1  # the second submission is served from the cache


def test_RAG_018_structured_wording_never_consults_the_model(make_env):
    env = make_env(assessor=FakeAssessor(checklist=MODEL_ITEMS))
    ingest(env, title="Auto", policy_plan_id="AUTO", effective_date="2025-01-01", content=WORDING)
    assert _codes(env) == ["photo-id", "policy-schedule", "photos-of-the-damage"]
    assert env.client.app.state.assessor.checklist_calls == 0


def test_RAG_018_no_requirements_and_no_wording(make_env, tmp_path):
    env = make_env()  # no Foundry: no model fallback
    ingest(
        env,
        title="Home",
        policy_plan_id="HOME",
        effective_date="2025-01-01",
        content="# Home\n\n## Cover\nWe cover your home.\n",
    )
    none = start_submission(env, policy_id=HOME_POLICY_ID)
    assert (none["checklist_status"], none["requirements"], none["complete"]) == ("NO_REQUIREMENTS", [], True)
    assert none["wording"]["title"] == "Home"

    empty = make_env(rag_database_path=str(tmp_path / "empty.sqlite3"))  # a store with no wording at all
    no_wording = start_submission(empty)
    assert (no_wording["checklist_status"], no_wording["wording"], no_wording["requirements"]) == (
        "NO_WORDING",
        None,
        [],
    )
