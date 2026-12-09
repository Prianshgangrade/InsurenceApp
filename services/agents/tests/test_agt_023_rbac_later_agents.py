"""AGT-023: roles on the later agents' routes (04 §5): the claim helper and plan advisor are CLIENT only, fraud
reports, the copilot and the security analyst are ADMIN only; a missing identity is 401; bad query values are 422."""

import pytest

from tests.conftest import ADMIN, ALICE, CLM_A, INTERNAL, Env

CLIENT_ROUTES = [
    ("post", "/agents/claim-helper/drafts", {"message": "My car was hit yesterday, ₹4,000 repair."}),
    ("post", "/agents/plan-advisor/advice", {"message": "car cover 5 lakh"}),
]
ADMIN_ROUTES = [
    ("get", "/agents/fraud/reports", None),
    ("get", f"/agents/fraud/reports/{CLM_A}", None),
    ("post", f"/agents/fraud/reports/{CLM_A}/scan", None),
    ("get", "/agents/copilot", None),
    ("post", "/agents/copilot/run", None),
    ("get", "/agents/copilot/decisions", None),
    ("get", "/agents/security-analyst/suggestions", None),
]


def call(env: Env, method: str, path: str, body, headers):
    return env.client.request(method.upper(), path, json=body, headers=headers)


@pytest.mark.parametrize(("method", "path", "body"), CLIENT_ROUTES)
def test_AGT_023_client_routes(env: Env, method, path, body):
    assert call(env, method, path, body, ADMIN).status_code == 403
    assert call(env, method, path, body, INTERNAL).status_code == 401
    assert call(env, method, path, body, ALICE).status_code == 200


@pytest.mark.parametrize(("method", "path", "body"), ADMIN_ROUTES)
def test_AGT_023_admin_routes(env: Env, method, path, body):
    forbidden = call(env, method, path, body, ALICE)
    assert forbidden.status_code == 403 and forbidden.json()["error"]["code"] == "FORBIDDEN"
    assert call(env, method, path, body, INTERNAL).status_code == 401
    assert call(env, method, path, body, ADMIN).status_code in (200, 404)


def test_AGT_023_query_validation(env: Env):
    assert env.client.get("/agents/fraud/reports?level=SEVERE", headers=ADMIN).status_code == 422
    assert env.client.get("/agents/copilot/decisions?decision=MAYBE", headers=ADMIN).status_code == 422
    assert env.client.get("/agents/fraud/reports/not-a-uuid", headers=ADMIN).status_code == 422
