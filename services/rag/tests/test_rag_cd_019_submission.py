"""RAG-019: POST /rag/claim-submissions (02 §8.1): shape, ownership, coverage rules, upstream failures, RBAC."""

import re

from tests.cd_support import start_submission
from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB, HEALTH_POLICY_ID, INTERNAL, POLICY_ID

UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def _post(env, headers=ALICE, **overrides):
    body = {"policy_id": POLICY_ID, "claim_type": "ACCIDENT", "incident_date": "2026-12-01", **overrides}
    return env.client.post("/rag/claim-submissions", json=body, headers=headers)


def test_RAG_019_a_client_starts_a_submission_for_an_own_active_policy(seeded):
    sub = start_submission(seeded)
    assert UUID4.match(sub["id"])
    assert sub["created_at"] == "2026-12-02T10:00:00.000Z"
    assert {k: sub[k] for k in ("owner_user_id", "policy_id", "claim_type", "status", "claim_id")} == {
        "owner_user_id": ALICE_ID, "policy_id": POLICY_ID, "claim_type": "ACCIDENT", "status": "OPEN", "claim_id": None,
    }  # fmt: skip
    assert sub["checklist_status"] == "READY" and sub["documents"] == [] and sub["complete"] is False
    assert sub["wording"] == {
        "doc_id": "5eed0001-0000-4000-8000-000000000001", "title": "Auto Insurance - Policy Wording",
        "version": 2, "effective_date": "2026-01-01",
    }  # fmt: skip
    assert [r["code"] for r in sub["requirements"]] == [
        "photo-id-of-the-policy-holder", "vehicle-registration-certificate-rc", "photos-of-the-damage",
        "repair-estimate-garage-letterhead", "driving-licence",
    ]  # fmt: skip
    assert set(sub["requirements"][0]) == {"code", "label", "description"}
    assert seeded.policy.calls[-1] == (POLICY_ID, "2026-12-01")  # call J carried the incident date

    # the owner and ADMIN can read it back; another client cannot (404, existence never leaked)
    url = f"/rag/claim-submissions/{sub['id']}"
    assert seeded.client.get(url, headers=ALICE).json() == sub
    assert seeded.client.get(url, headers=ADMIN).status_code == 200
    assert seeded.client.get(url, headers=BOB).status_code == 404
    assert seeded.client.get("/rag/claim-submissions/not-a-uuid", headers=ALICE).status_code == 404

    # the health policy has its own checklist (HEALTH wording, MEDICAL claim)
    medical = start_submission(seeded, "MEDICAL", HEALTH_POLICY_ID)
    assert [r["label"] for r in medical["requirements"]] == [
        "Photo ID of the insured person", "Hospital discharge summary", "Itemised hospital bill",
        "Doctor's prescription or diagnosis report",
    ]  # fmt: skip


def test_RAG_019_rules_errors_and_roles(seeded):
    # a policy that belongs to someone else, and one that does not exist: both 404 NOT_FOUND
    assert _post(seeded, headers=BOB).status_code == 404
    unknown = _post(seeded, policy_id="55555555-5555-4555-8555-555555555555")
    assert (unknown.status_code, unknown.json()["error"]["code"]) == (404, "NOT_FOUND")

    # coverage rules relayed with the reason as the error code
    seeded.policy.add(
        "66666666-6666-4666-8666-666666666666", covered=False, reason="POLICY_NOT_ACTIVE", status="CANCELLED"
    )
    seeded.policy.add("77777777-7777-4777-8777-777777777777", covered=False, reason="INCIDENT_OUTSIDE_COVERAGE_PERIOD")
    seeded.policy.add("88888888-8888-4888-8888-888888888888", start=None)  # never activated
    for pid, code in (
        ("66666666-6666-4666-8666-666666666666", "POLICY_NOT_ACTIVE"),
        ("77777777-7777-4777-8777-777777777777", "INCIDENT_OUTSIDE_COVERAGE_PERIOD"),
        ("88888888-8888-4888-8888-888888888888", "POLICY_NOT_ACTIVE"),
    ):
        response = _post(seeded, policy_id=pid)
        assert (response.status_code, response.json()["error"]["code"]) == (422, code)

    # validation: unknown field, bad claim type, bad date
    for bad in ({"extra": 1}, {"claim_type": "FIRE"}, {"incident_date": "2026-13-45"}):
        response = _post(seeded, **bad)
        assert (response.status_code, response.json()["error"]["code"]) == (422, "VALIDATION_ERROR")

    # upstream failures: Policy down -> 502, slow -> 504
    seeded.policy.down = True
    assert _post(seeded).status_code == 502
    seeded.policy.down, seeded.policy.timeout = False, True
    timeout = _post(seeded)
    assert (timeout.status_code, timeout.json()["error"]["code"]) == (504, "UPSTREAM_TIMEOUT")
    seeded.policy.timeout = False

    # roles and the key: ADMIN may not start one; no identity / no key
    assert _post(seeded, headers=ADMIN).status_code == 403
    assert seeded.client.post("/rag/claim-submissions", json={}, headers=INTERNAL).status_code == 401
    assert seeded.client.post("/rag/claim-submissions", json={}).status_code == 401
