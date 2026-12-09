"""POL-025: GET /internal/policies/expiring (02 §2, call S): stored ACTIVE policies ending between today and the date,
end_date asc; pending / cancelled / already-ended policies excluded; date required; internal key required."""

from datetime import timedelta

from tests.conftest import ALICE_ID, BOB, BOB_ID, INTERNAL, assert_error, make_active_policy, make_policy


def test_POL_025_expiring_lists_active_policies_up_to_the_date(client):
    alice = make_active_policy(client)  # paid 2026-12-01 -> ends 2027-11-30
    bob = make_active_policy(client, headers=BOB)
    make_policy(client)  # PENDING_PAYMENT: never listed
    end = alice["end_date"]
    assert end == "2027-11-30" and bob["end_date"] == end

    body = client.get(f"/internal/policies/expiring?end_on_or_before={end}", headers=INTERNAL).json()
    got = {i["policy_id"]: i for i in body["items"]}
    assert set(got) == {alice["id"], bob["id"]}
    assert got[alice["id"]] == {
        "policy_id": alice["id"],
        "owner_user_id": ALICE_ID,
        "product_type": "AUTO",
        "end_date": end,
    }
    assert got[bob["id"]]["owner_user_id"] == BOB_ID
    early = client.get("/internal/policies/expiring?end_on_or_before=2027-11-29", headers=INTERNAL).json()
    assert early == {"items": []}

    client.clock.advance(timedelta(days=366))  # the policies have ended: no longer "expiring"
    later = client.get("/internal/policies/expiring?end_on_or_before=2028-12-31", headers=INTERNAL).json()
    assert later == {"items": []}


def test_POL_025_expiring_validation_and_guard(client):
    assert_error(client.get("/internal/policies/expiring"), 401, "UNAUTHENTICATED")
    assert_error(client.get("/internal/policies/expiring", headers=INTERNAL), 422, "VALIDATION_ERROR")
    assert_error(
        client.get("/internal/policies/expiring?end_on_or_before=soon", headers=INTERNAL), 422, "VALIDATION_ERROR"
    )
