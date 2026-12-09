"""RAG-032: GET /internal/claim-assessments/{claim_id} (02 §8.1, call V) returns the same ClaimAssessment the ADMIN
route returns, for the agents service's admin pass; X-Internal-Key only, user headers ignored; 404 when none yet."""

from tests.cd_support import assessment_request, request_assessment
from tests.conftest import ADMIN, ALICE, CLAIM_ID, INTERNAL
from tests.test_rag_cd_024_assessment_api import _ready_env


def test_RAG_032_the_internal_read_matches_the_admin_view(make_env):
    env, sid, _ = _ready_env(make_env)
    missing = env.client.get(f"/internal/claim-assessments/{CLAIM_ID}", headers=INTERNAL)
    assert missing.status_code == 404 and missing.json()["error"]["code"] == "NOT_FOUND"
    request_assessment(env, assessment_request(sid))
    internal = env.client.get(f"/internal/claim-assessments/{CLAIM_ID}", headers=INTERNAL)
    assert internal.status_code == 200
    assert internal.json() == env.client.get(f"/rag/claim-assessments/{CLAIM_ID}", headers=ADMIN).json()
    assert internal.json()["state"] == "READY"
    # a CLIENT's headers change nothing; no key -> 401
    assert env.client.get(f"/internal/claim-assessments/{CLAIM_ID}", headers={**ALICE, **INTERNAL}).status_code == 200
    assert env.client.get(f"/internal/claim-assessments/{CLAIM_ID}").status_code == 401
