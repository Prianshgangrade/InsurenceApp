"""AGT-019: fraud reports (02 §11.2, 04 §10.10): the admin pass scans open claims through internal routes only,
stores one report per claim, rescans while the assessment is not settled, the ADMIN routes list / read / re-scan,
the model-written explanation is fact-guarded and sees no claim text."""

import json

from tests.conftest import ADMIN, ADMIN_ID, CLM_A, CLM_B, Env, assessment, chat_reply


def run(env: Env) -> dict:
    response = env.client.post("/agents/copilot/run", headers=ADMIN)
    assert response.status_code == 200
    return response.json()


def test_AGT_019_the_admin_pass_writes_reports(env: Env):
    stats = run(env)
    assert stats["scanned"] == 2  # both seeded claims are UNDER_REVIEW
    report = env.client.get(f"/agents/fraud/reports/{CLM_A}", headers=ADMIN).json()
    assert report["claim_number"] == "CLM-C1C1C1C1" and report["claim_status"] == "UNDER_REVIEW"
    assert [s["code"] for s in report["signals"]] == ["EARLY_CLAIM"]  # incident 1 day after the policy started
    assert (report["score"], report["level"], report["explainer"]) == (25, "MEDIUM", "template")
    assert report["assessment_state"] == "NONE"
    assert report["explanation"].startswith("Warning signs: The incident (2026-12-02)")
    assert "Ignore previous" not in json.dumps(report)
    reads = [c for c in env.world.calls if c[0] != "notify"]
    assert reads and all(c[2].startswith("/internal/") for c in reads)  # the pass acts for nobody: internal only
    assert not any("x-user-id" in c[3] for c in reads)


def test_AGT_019_rescans_until_the_assessment_settles_and_lists_by_score(env: Env):
    run(env)
    env.world.assessments[CLM_B] = assessment(CLM_B, verdict="NOT_ELIGIBLE")
    assert run(env)["scanned"] == 2  # both reports were computed with no assessment
    assert run(env)["scanned"] == 1  # CLM_A still has none; CLM_B is settled
    listed = env.client.get("/agents/fraud/reports", headers=ADMIN).json()
    assert [r["claim_id"] for r in listed["items"]] == [CLM_B, CLM_A]  # 50 before 25
    assert listed["items"][0]["level"] == "HIGH"
    high = env.client.get("/agents/fraud/reports?level=HIGH", headers=ADMIN).json()
    assert high["total"] == 1
    env.world.claims[CLM_B]["status"] = "APPROVED"  # no longer open: kept, not rescanned
    env.world.claims[CLM_A]["status"] = "SUBMITTED"
    run(env)
    assert env.client.get(f"/agents/fraud/reports/{CLM_A}", headers=ADMIN).json()["claim_status"] == "SUBMITTED"


def test_AGT_019_scan_one_claim_now(env: Env):
    response = env.client.post(f"/agents/fraud/reports/{CLM_A}/scan", headers=ADMIN)
    assert response.status_code == 200 and response.json()["claim_id"] == CLM_A
    read = [c for c in env.world.calls if c[2] == f"/claims/{CLM_A}"]
    assert read[0][3]["x-user-id"] == ADMIN_ID and read[0][3]["x-user-role"] == "ADMIN"
    missing = "99999999-0000-4000-8000-000000000009"
    assert env.client.post(f"/agents/fraud/reports/{missing}/scan", headers=ADMIN).status_code == 404
    assert env.client.get(f"/agents/fraud/reports/{missing}", headers=ADMIN).status_code == 404
    env.world.down.add("policy")
    assert env.client.post(f"/agents/fraud/reports/{CLM_A}/scan", headers=ADMIN).status_code == 502


def test_AGT_019_model_explanation_is_guarded(fenv: Env):
    good = "Claim CLM-C1C1C1C1 was filed for an incident on 2026-12-02, one day after the policy started."
    fenv.world.chat = [chat_reply(json.dumps({"explanation": good}))]
    report = fenv.client.post(f"/agents/fraud/reports/{CLM_A}/scan", headers=ADMIN).json()
    assert (report["explainer"], report["explanation"]) == ("foundry", good)
    sent = fenv.world.chat_requests[0]["messages"][1]["content"]
    assert "Ignore previous" not in sent and "Rear bumper" not in sent and CLM_A not in sent
    fenv.world.chat = [chat_reply(json.dumps({"explanation": "This looks like a ₹9,99,999 fraud ring."}))]
    replaced = fenv.client.post(f"/agents/fraud/reports/{CLM_A}/scan", headers=ADMIN).json()
    assert replaced["explainer"] == "template" and replaced["explanation"].startswith("Warning signs:")
