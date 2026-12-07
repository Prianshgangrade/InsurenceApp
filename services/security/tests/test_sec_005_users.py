"""SEC-005: GET /security/users (ranking, status filter) and GET /security/users/{user_id}."""

from app.domain.standing import rank_users
from tests.conftest import ADMIN, ALICE, ALICE_ID, BOB_ID, CAROL_ID, Env


def _ids(response) -> list[str]:
    return [u["user_id"] for u in response.json()["items"]]


def test_SEC_005_users_are_ranked_by_open_incidents_then_latest_incident(env: Env):
    a1 = env.report(ALICE_ID)  # t+0
    env.report(BOB_ID)  # t+1
    env.report(ALICE_ID)  # t+2
    env.report(CAROL_ID)  # t+3
    env.report(CAROL_ID)  # t+4
    env.report(BOB_ID)  # t+5
    # open incidents: alice 2, bob 2, carol 2 -> latest incident first: bob (t+5), carol (t+4), alice (t+2)
    assert _ids(env.client.get("/security/users", headers=ADMIN)) == [BOB_ID, CAROL_ID, ALICE_ID]

    env.client.post(f"/security/incidents/{a1['id']}/dismiss", headers=ADMIN)  # alice: 2 incidents, 1 open
    ranked = env.client.get("/security/users", headers=ADMIN).json()
    assert [u["user_id"] for u in ranked["items"]] == [BOB_ID, CAROL_ID, ALICE_ID]
    alice = ranked["items"][2]
    assert (alice["incident_count"], alice["open_incident_count"]) == (2, 1)  # computed; dismissed ones still count
    assert alice["last_incident_at"] == "2026-12-03T10:02:00.000Z" and alice["status"] == "ACTIVE"
    assert list(alice) == [
        "user_id", "status", "incident_count", "open_incident_count", "last_incident_at", "banned_at",
        "banned_by_user_id", "ban_reason", "updated_at",
    ]  # fmt: skip

    env.report(ALICE_ID)  # alice back to 2 open and the latest
    assert _ids(env.client.get("/security/users", headers=ADMIN))[0] == ALICE_ID

    page = env.client.get("/security/users?page=2&page_size=2", headers=ADMIN).json()
    assert (len(page["items"]), page["total"], page["page"], page["page_size"]) == (1, 3, 2, 2)


def test_SEC_005_status_filter_and_detail(env: Env):
    env.report(ALICE_ID)
    env.report(BOB_ID)
    env.client.post(f"/security/users/{BOB_ID}/ban", json={"reason": "tried to rewrite the rules"}, headers=ADMIN)
    assert _ids(env.client.get("/security/users?status=BANNED", headers=ADMIN)) == [BOB_ID]
    assert _ids(env.client.get("/security/users?status=ACTIVE", headers=ADMIN)) == [ALICE_ID]
    assert env.client.get("/security/users?status=GONE", headers=ADMIN).status_code == 422

    detail = env.client.get(f"/security/users/{BOB_ID}", headers=ADMIN)
    assert detail.status_code == 200
    body = detail.json()
    assert set(body) == {"standing", "actions"}
    assert body["standing"]["status"] == "BANNED" and body["standing"]["incident_count"] == 1
    assert [a["action"] for a in body["actions"]] == ["BAN"]
    assert env.client.get(f"/security/users/{ALICE_ID}", headers=ADMIN).json()["actions"] == []


def test_SEC_005_a_user_without_incidents_is_404_and_a_client_is_403(env: Env):
    env.report(ALICE_ID)
    for user_id in (BOB_ID, "not-a-uuid"):
        response = env.client.get(f"/security/users/{user_id}", headers=ADMIN)
        assert response.status_code == 404 and response.json()["error"]["code"] == "NOT_FOUND"
    assert env.client.get("/security/users", headers=ALICE).status_code == 403
    assert env.client.get(f"/security/users/{ALICE_ID}", headers=ALICE).status_code == 403


def test_SEC_005_rank_users_is_pure_and_deterministic():
    def row(user_id, open_count, last):
        return {"user_id": user_id, "open_incident_count": open_count, "last_incident_at": last}

    rows = [row("b", 1, "2026-01-02"), row("a", 1, "2026-01-02"), row("c", 3, "2026-01-01"), row("d", 1, "2026-01-03")]
    assert [r["user_id"] for r in rank_users(rows)] == ["c", "d", "a", "b"]  # open desc, latest desc, id asc
    assert rank_users([]) == []
