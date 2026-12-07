"""RAG-017: the wording that governs a claim is the version in force on the POLICY START date (04 §6.9.1) - not the
incident date and not today."""

from tests.cd_support import start_submission
from tests.conftest import ADMIN_ID, OLD_POLICY_ID, POLICY_ID, ingest


def test_RAG_017_the_wording_in_force_on_the_policy_start_date_governs(seeded):
    # store level: seeded AUTO wording has v1 (effective 2025-01-01, 30 days) and v2 (2026-01-01, 15 days)
    versions = lambda day: [r["version"] for r in seeded.store.applicable_wording("AUTO", day)[0]]  # noqa: E731
    assert versions("2025-06-01") == [1]
    assert versions("2026-12-01") == [2]
    assert versions("2024-12-31") == []  # nothing in force yet

    # API level: both incidents happen after v2 took effect (and the fixed "today" is 2026-12-02)...
    old = start_submission(seeded, policy_id=OLD_POLICY_ID, incident_date="2026-02-01")  # policy started 2025-12-15
    new = start_submission(seeded, policy_id=POLICY_ID, incident_date="2026-12-01")  # policy started 2026-12-01
    # ...but the older policy keeps the terms it was bought under
    assert old["wording"]["version"] == 1 and old["wording"]["effective_date"] == "2025-01-01"
    assert new["wording"]["version"] == 2 and new["wording"]["effective_date"] == "2026-01-01"
    assert old["wording"]["title"] == "Auto Insurance - Policy Wording"

    # only the product's PUBLIC policy wording counts: a general (no plan) document and an ADMIN-only AUTO wording
    # that both "require documents" must not change the checklist
    stray = "# Stray\n\n## Documents required for a claim\n### All claims\n- Stray form: should never be asked for\n"
    ingest(seeded, title="General terms", policy_plan_id=None, effective_date="2025-01-01", content=stray)
    ingest(seeded, title="Internal AUTO notes", policy_plan_id="AUTO", visibility_role="ADMIN", content=stray)
    ingest(
        seeded,
        title="Owner AUTO note",
        policy_plan_id="AUTO",
        visibility_role="OWNER",
        owner_user_id=ADMIN_ID,
        content=stray,
    )
    refs, chunks = seeded.store.applicable_wording("AUTO", "2026-12-01")
    assert [r["title"] for r in refs] == ["Auto Insurance - Policy Wording"]
    assert all("Stray form" not in c.text for c in chunks)
    assert all(c.doc_id == refs[0]["doc_id"] and c.version == 2 for c in chunks)
