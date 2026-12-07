"""SEC-006: ban and unban (04 §9): only an ADMIN, reason rules, 404 / 409, history, events, nothing automatic."""

import pytest

from app.domain.standing import next_status
from tests.conftest import ADMIN, ADMIN2, ADMIN2_ID, ADMIN_ID, ALICE, ALICE_ID, BOB_ID, Env, incident_body

REASON = "repeated attempts to rewrite the assistant's rules"


def _ban(env: Env, user_id: str = ALICE_ID, reason: str = REASON, headers=ADMIN):
    return env.client.post(f"/security/users/{user_id}/ban", json={"reason": reason}, headers=headers)


def _unban(env: Env, user_id: str = ALICE_ID, json=None, headers=ADMIN):
    return env.client.post(f"/security/users/{user_id}/unban", json=json, headers=headers)


def test_SEC_006_ban_rules_and_check_order(env: Env):
    env.report(ALICE_ID)
    for bad in ({"reason": "too short"}, {"reason": "x" * 301}, {}, {"reason": REASON, "extra": 1}, {"reason": None}):
        response = env.client.post(f"/security/users/{ALICE_ID}/ban", json=bad, headers=ADMIN)
        assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR", bad
    assert (
        env.client.post(f"/security/users/{ALICE_ID}/ban", json={"reason": "   short   "}, headers=ADMIN).status_code
        == 422
    )
    assert env.client.get(f"/security/users/{ALICE_ID}", headers=ADMIN).json()["standing"]["status"] == "ACTIVE"

    assert _ban(env, headers=ALICE).status_code == 403  # role first
    unknown = _ban(env, user_id=BOB_ID)  # a user with no incident cannot be banned (so no ADMIN id ever can)
    assert unknown.status_code == 404 and unknown.json()["error"]["code"] == "NOT_FOUND"
    assert _ban(env, user_id="not-a-uuid").status_code == 404
    assert (
        env.client.post(f"/security/users/{BOB_ID}/ban", json={"reason": "no"}, headers=ADMIN).status_code == 422
    )  # 422 before 404


def test_SEC_006_ban_then_unban_with_history_and_events(env: Env):
    first = env.report(ALICE_ID)
    env.report(ALICE_ID)
    sent = len(env.notify.events)  # the two incident events

    banned = _ban(env)
    assert banned.status_code == 200
    standing = banned.json()
    assert (standing["status"], standing["banned_by_user_id"], standing["ban_reason"]) == ("BANNED", ADMIN_ID, REASON)
    assert standing["banned_at"] == "2026-12-03T10:02:00.000Z" and standing["incident_count"] == 2
    event = env.notify.events[sent]
    assert (event["event_type"], event["actor_user_id"], event["actor_role"]) == ("USER_BANNED", ADMIN_ID, "ADMIN")
    assert (event["entity_type"], event["entity_id"], event["data"]) == ("USER", ALICE_ID, {"incident_count": 2})
    assert event["recipient_user_id"] == ALICE_ID
    assert event["notification"] == {
        "title": "Access suspended",
        "message": "Your access to the assistant and to filing claims has been suspended. Please contact support.",
    }
    assert REASON not in str(event)

    again = _ban(env, headers=ADMIN2)
    assert again.status_code == 409 and again.json()["error"]["code"] == "INVALID_STATE_TRANSITION"
    assert len(env.notify.events) == sent + 1  # no event for a refused change

    env.clock.tick()
    unbanned = _unban(env, headers=ADMIN2)  # no body at all: the reason is optional
    assert unbanned.status_code == 200
    after = unbanned.json()
    assert (after["status"], after["banned_at"], after["banned_by_user_id"], after["ban_reason"]) == (
        "ACTIVE",
        None,
        None,
        None,
    )
    event = env.notify.events[sent + 1]
    assert (event["event_type"], event["actor_user_id"], event["data"], event["recipient_user_id"]) == (
        "USER_UNBANNED", ADMIN2_ID, {}, ALICE_ID,
    )  # fmt: skip
    assert event["notification"] == {
        "title": "Access restored",
        "message": "Your access to the assistant and to filing claims has been restored.",
    }

    not_banned = _unban(env)
    assert not_banned.status_code == 409 and not_banned.json()["error"]["code"] == "INVALID_STATE_TRANSITION"
    assert _unban(env, user_id=BOB_ID).status_code == 404
    assert _unban(env, headers=ALICE).status_code == 403

    env.clock.tick()
    assert _ban(env, reason="second offence: same behaviour again").status_code == 200  # can be banned again
    _unban(env, json={"reason": "judged a false alarm after review"})
    actions = env.client.get(f"/security/users/{ALICE_ID}", headers=ADMIN).json()["actions"]
    assert [a["action"] for a in actions] == ["UNBAN", "BAN", "UNBAN", "BAN"]  # newest first, nothing lost
    assert actions[0]["reason"] == "judged a false alarm after review" and actions[2]["reason"] is None
    assert actions[3]["reason"] == REASON and actions[3]["actor_user_id"] == ADMIN_ID
    assert actions[2]["actor_user_id"] == ADMIN2_ID
    assert first["id"]  # the incidents are untouched by all of this
    assert env.client.get("/security/incidents", headers=ADMIN).json()["total"] == 2


def test_SEC_006_nothing_is_ever_banned_automatically(env: Env):
    for _ in range(12):
        response = env.client.post(
            "/internal/incidents", json=incident_body(), headers={"X-Internal-Key": "test-internal-key"}
        )
        assert response.status_code == 201
    standing = env.client.get(f"/security/users/{ALICE_ID}", headers=ADMIN).json()
    assert standing["standing"]["status"] == "ACTIVE" and standing["standing"]["incident_count"] == 12
    assert standing["actions"] == []
    assert not [e for e in env.notify.events if e["event_type"] in ("USER_BANNED", "USER_UNBANNED")]


def test_SEC_006_a_notify_failure_never_blocks_a_ban(env: Env):
    env.report(ALICE_ID)
    env.notify.raises = True
    assert _ban(env).status_code == 200
    assert _unban(env).status_code == 200


@pytest.mark.parametrize(
    ("current", "action", "expected"),
    [("ACTIVE", "BAN", "BANNED"), ("BANNED", "UNBAN", "ACTIVE"), ("BANNED", "BAN", None), ("ACTIVE", "UNBAN", None)],
)
def test_SEC_006_next_status_is_pure(current: str, action: str, expected: str | None):
    assert next_status(current, action) == expected
