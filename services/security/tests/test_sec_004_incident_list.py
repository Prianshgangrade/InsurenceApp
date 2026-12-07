"""SEC-004: GET /security/incidents and POST /security/incidents/{id}/dismiss."""

from tests.conftest import ADMIN, ADMIN2, ADMIN2_ID, ADMIN_ID, ALICE, ALICE_ID, BOB_ID, CAROL_ID, CLAIM_ID, Env


def _seed(env: Env) -> list[dict]:
    return [
        env.report(ALICE_ID),
        env.report(BOB_ID, source="CLAIM_DESCRIPTION", claim_id=CLAIM_ID),
        env.report(ALICE_ID, source="CLAIM_DESCRIPTION", claim_id=CLAIM_ID),
        env.report(CAROL_ID),
    ]


def test_SEC_004_list_newest_first_with_filters_and_pagination(env: Env):
    a1, b1, a2, c1 = _seed(env)
    listing = env.client.get("/security/incidents", headers=ADMIN).json()
    assert [i["id"] for i in listing["items"]] == [c1["id"], a2["id"], b1["id"], a1["id"]]  # newest first
    assert (listing["page"], listing["page_size"], listing["total"]) == (1, 20, 4)

    by_user = env.client.get(f"/security/incidents?user_id={ALICE_ID}", headers=ADMIN).json()
    assert [i["id"] for i in by_user["items"]] == [a2["id"], a1["id"]]
    by_source = env.client.get("/security/incidents?source=CLAIM_DESCRIPTION", headers=ADMIN).json()
    assert {i["id"] for i in by_source["items"]} == {b1["id"], a2["id"]}
    both = env.client.get(f"/security/incidents?source=CLAIM_DESCRIPTION&user_id={BOB_ID}", headers=ADMIN).json()
    assert [i["id"] for i in both["items"]] == [b1["id"]]

    first = env.client.get("/security/incidents?page=1&page_size=3", headers=ADMIN).json()
    second = env.client.get("/security/incidents?page=2&page_size=3", headers=ADMIN).json()
    assert (len(first["items"]), len(second["items"]), first["total"]) == (3, 1, 4)
    assert second["items"][0]["id"] == a1["id"]

    for bad in ("status=DONE", "source=EMAIL", "user_id=alice", "page=0", "page_size=0", "page_size=101"):
        assert env.client.get(f"/security/incidents?{bad}", headers=ADMIN).status_code == 422, bad


def test_SEC_004_dismiss_is_idempotent_records_the_reviewer_and_feeds_the_status_filter(env: Env):
    a1, b1, *_ = _seed(env)
    path = f"/security/incidents/{a1['id']}/dismiss"
    first = env.client.post(path, headers=ADMIN)
    assert first.status_code == 200
    dismissed = first.json()
    assert dismissed["status"] == "DISMISSED"
    assert dismissed["reviewed_by_user_id"] == ADMIN_ID and dismissed["reviewed_at"] == "2026-12-03T10:04:00.000Z"
    assert dismissed["snippet"] == a1["snippet"]  # dismissed, not deleted

    env.clock.tick(3600)
    again = env.client.post(path, headers=ADMIN2)  # a repeat (even by another admin) changes nothing
    assert again.status_code == 200 and again.json() == dismissed
    assert again.json()["reviewed_by_user_id"] != ADMIN2_ID

    open_ids = {i["id"] for i in env.client.get("/security/incidents?status=OPEN", headers=ADMIN).json()["items"]}
    done_ids = {i["id"] for i in env.client.get("/security/incidents?status=DISMISSED", headers=ADMIN).json()["items"]}
    assert a1["id"] in done_ids and a1["id"] not in open_ids and b1["id"] in open_ids
    assert env.client.get("/security/incidents", headers=ADMIN).json()["total"] == 4  # nothing was deleted
    assert env.notify.events[-1]["event_type"] == "SECURITY_INCIDENT_RECORDED"  # dismissing emits nothing


def test_SEC_004_unknown_incident_is_404_and_a_client_is_403(env: Env):
    for incident_id in ("00000000-0000-4000-8000-00000000ffff", "not-a-uuid"):
        response = env.client.post(f"/security/incidents/{incident_id}/dismiss", headers=ADMIN)
        assert response.status_code == 404 and response.json()["error"]["code"] == "NOT_FOUND"
    a1 = env.report(ALICE_ID)
    assert env.client.get("/security/incidents", headers=ALICE).status_code == 403
    denied = env.client.post(f"/security/incidents/{a1['id']}/dismiss", headers=ALICE)
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "FORBIDDEN"
    still_open = env.client.get("/security/incidents?status=OPEN", headers=ADMIN).json()["total"]
    assert still_open == 1
