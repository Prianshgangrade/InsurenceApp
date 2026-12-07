"""SEC-003: GET /internal/users/{id}/standing (call M)."""

from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB_ID, INTERNAL, Env


def _standing(env: Env, user_id: str, headers=INTERNAL):
    return env.client.get(f"/internal/users/{user_id}/standing", headers=headers)


def test_SEC_003_active_for_unknown_banned_after_ban_active_after_unban(env: Env):
    assert _standing(env, ALICE_ID).json() == {"user_id": ALICE_ID, "status": "ACTIVE"}  # no record at all

    env.report(ALICE_ID)  # an incident alone is only a record: nobody is banned automatically
    assert _standing(env, ALICE_ID).json()["status"] == "ACTIVE"

    assert (
        env.client.post(
            f"/security/users/{ALICE_ID}/ban", json={"reason": "repeated injection attempts"}, headers=ADMIN
        ).status_code
        == 200
    )
    assert _standing(env, ALICE_ID).json() == {"user_id": ALICE_ID, "status": "BANNED"}  # immediately, no cache
    assert _standing(env, BOB_ID).json()["status"] == "ACTIVE"  # only that user

    assert env.client.post(f"/security/users/{ALICE_ID}/unban", headers=ADMIN).status_code == 200
    assert _standing(env, ALICE_ID).json()["status"] == "ACTIVE"


def test_SEC_003_a_non_uuid_is_422_and_user_headers_are_ignored(env: Env):
    response = _standing(env, "not-a-uuid")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    assert response.json()["error"]["details"][0]["field"] == "user_id"

    env.report(ALICE_ID)
    env.client.post(f"/security/users/{ALICE_ID}/ban", json={"reason": "repeated injection attempts"}, headers=ADMIN)
    assert _standing(env, ALICE_ID, headers=ALICE).json()["status"] == "BANNED"  # who asks changes nothing
    assert set(_standing(env, ALICE_ID).json()) == {"user_id", "status"}  # no reason, no snippet
