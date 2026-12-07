"""PRF-005 reveal, PRF-006 search, PRF-007 admin lookup, PRF-008 no PII in logs / events / errors."""

import json
import logging

from tests.conftest import ADMIN, ADMIN_ID, ALICE, ALICE_ID, BOB, BOB_ID, HIDDEN, MASKED, NEEDLES, PROFILE, Env, save


def test_PRF_005_reveal_returns_only_the_requested_fields_and_audits_names_only(env: Env):
    c = env.client
    reveal = lambda fields, headers=ALICE: c.post("/profile/reveal", json={"fields": fields}, headers=headers)  # noqa: E731
    assert reveal(["phone"]).status_code == 404  # no profile yet
    save(env)

    one = reveal(["phone"])
    assert one.status_code == 200 and one.json() == {"values": {"phone": "9876543210"}}  # plaintext, only that field
    two = reveal(["address", "pan"]).json()["values"]
    assert two == {"address": PROFILE["address"], "pan": "ABCDE1234F"}
    everything = reveal(["full_name", "date_of_birth", "phone", "email", "pan", "aadhaar_last4", "address"]).json()[
        "values"
    ]
    assert everything == PROFILE
    save(env, pan=None)
    assert reveal(["pan"]).json() == {"values": {"pan": None}}

    for bad in ([], ["phone", "phone"], ["password"], ["phone"] * 8, "phone"):
        response = reveal(bad)
        assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR", bad
    assert c.post("/profile/reveal", json={"fields": ["phone"], "extra": 1}, headers=ALICE).status_code == 422
    assert c.post("/profile/reveal", json={"fields": ["phone"]}, headers=ADMIN).status_code == 403  # owner only
    assert reveal(["phone"], BOB).status_code == 404  # Bob has no profile: Alice's data is not reachable

    revealed = [e for e in env.notify.events if e["event_type"] == "PROFILE_REVEALED"]
    assert [e["data"] for e in revealed][:2] == [{"fields": ["phone"]}, {"fields": ["address", "pan"]}]
    assert not any(needle in json.dumps(e) for e in revealed for needle in NEEDLES)  # field names only, never values


def test_PRF_006_search_own_details_case_insensitive_and_masked(env: Env):
    c = env.client
    search = lambda q, headers=ALICE: c.get("/profile/search", params={"q": q}, headers=headers)  # noqa: E731
    assert search("alice").status_code == 404  # no profile yet
    save(env)

    by_value = search("alice").json()["items"]  # name and email both contain it, in field order
    assert by_value == [
        {"field": "full_name", "label": "Full name", "value": MASKED["full_name"]},
        {"field": "email", "label": "Email", "value": MASKED["email"]},
    ]
    assert search("ALICE").json() == {"items": by_value}  # case-insensitive
    address = search("bengal").json()["items"]
    assert address == [{"field": "address", "label": "Address", "value": "12 ***, Bengaluru, Karnataka, 560***"}]
    assert search("karnataka").json()["items"][0]["field"] == "address"  # any address part
    assert search("560001").json()["items"][0]["field"] == "address"  # matches the hidden pincode, shows it masked
    assert search("9876").json()["items"] == [{"field": "phone", "label": "Phone", "value": "******3210"}]
    assert search("phone").json()["items"][0]["field"] == "phone"  # matches the label
    assert search("ABCDE1").json()["items"][0]["value"] == "ABCDE****F"
    assert search("zzzz").json() == {"items": []}

    assert search("a").status_code == 422  # at least 2 characters
    assert search("x" * 61).status_code == 422
    assert search("  ").status_code == 422
    assert c.get("/profile/search", headers=ALICE).status_code == 422  # q is required
    assert search("alice", ADMIN).status_code == 403
    assert search("alice", BOB).status_code == 404  # Bob never sees Alice's profile
    save(env, pan=None)
    assert search("pan").json() == {"items": []}  # a field that is not set cannot match, not even by label
    assert not any(needle in search("sh").text for needle in HIDDEN)


def test_PRF_007_admin_lookup_by_exact_blind_index_masked_only(env: Env):
    c = env.client
    save(env)
    save(env, BOB, full_name="Bob Verma", email="bob@example.com", phone="9123456780", pan="PQRST6789U")
    lookup = lambda headers=ADMIN, **q: c.get("/profile/customers", params=q, headers=headers)  # noqa: E731

    expected = {
        "user_id": ALICE_ID,
        "full_name": "A**** S*****",
        "email": "a***@example.com",
        "phone": "******3210",
        "updated_at": "2026-12-02T10:00:00.000Z",
    }
    assert lookup(email="alice@example.com").json() == {"items": [expected]}
    assert lookup(email="  ALICE@Example.COM ").json() == {"items": [expected]}  # normalized: case + spaces
    for phone in ("9876543210", "98765 43210", "+91 98765-43210", "09876543210"):
        assert lookup(phone=phone).json() == {"items": [expected]}, phone
    assert lookup(pan="abcde1234f").json() == {"items": [expected]}  # normalized: upper-case
    assert lookup(pan="PQRST6789U").json()["items"][0]["user_id"] == BOB_ID
    assert lookup(email="nobody@example.com").json() == {"items": []}  # valid but unknown
    assert lookup(phone="9000000000").json() == {"items": []}

    full = lookup(email="alice@example.com").text
    assert not any(needle in full for needle in NEEDLES)  # masked only: no plaintext in the lookup response

    for query in (
        {},
        {"email": "a@b.co", "phone": "9876543210"},
        {"email": "a@b.co", "pan": "ABCDE1234F", "phone": "9876543210"},
    ):
        response = lookup(**query)
        assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR", query
    for bad in ({"phone": "123"}, {"pan": "NOTAPAN"}, {"email": "no-at-sign"}, {"email": ""}):
        response = lookup(**bad)
        assert response.status_code == 422, bad
        value = next(iter(bad.values()))
        assert not value or value not in response.text  # the bad value is not echoed back
    assert lookup(ALICE, email="alice@example.com").status_code == 403  # CLIENT may not look customers up
    assert c.get("/profile/customers", params={"email": "a@b.co"}, headers=INTERNAL_ONLY).status_code == 401

    events = [e for e in env.notify.events if e["event_type"] == "PROFILE_LOOKUP"]
    assert events[0]["actor_user_id"] == ADMIN_ID and events[0]["actor_role"] == "ADMIN"
    assert events[0]["entity_id"] == ALICE_ID and events[0]["data"] == {"by": "email", "found": True}
    unknown = [e for e in events if e["data"]["found"] is False]
    assert unknown and unknown[0]["entity_id"] is None


INTERNAL_ONLY = {"X-Internal-Key": "test-internal-key"}


def test_PRF_008_no_pii_in_logs_events_or_errors_and_notify_is_best_effort(env: Env, caplog):
    caplog.set_level(logging.DEBUG)
    c = env.client
    save(env)  # create
    save(env, full_name="Alice Q Sharma")  # update
    c.post("/profile/reveal", json={"fields": ["pan", "address"]}, headers=ALICE)
    c.get("/profile/search", params={"q": "alice"}, headers=ALICE)
    c.get("/profile/customers", params={"email": "alice@example.com"}, headers=ADMIN)
    c.get("/profile/customers", params={"pan": "ABCDE1234F"}, headers=ADMIN)
    c.get("/profile", headers=ALICE)
    errors = [
        save(env, phone="12345", pan="BADPAN"),
        save(env, aadhaar_last4="123412341234"),
        c.get("/profile/customers", params={"phone": "98765"}, headers=ADMIN),
        c.put(
            "/profile", content='{"full_name": "Alice Sharma", ', headers={**ALICE, "Content-Type": "application/json"}
        ),
    ]
    assert all(r.status_code in (400, 422) for r in errors)

    # the TestClient (the CALLER) logs its own request URLs incl. query strings via httpx; the service logs only paths
    service_logs = "\n".join(r.getMessage() for r in caplog.records if "testserver" not in r.getMessage())
    everything = service_logs + json.dumps(env.notify.events) + "".join(r.text for r in errors)
    leaked = [
        n
        for n in NEEDLES + ["Alice Q Sharma", "A**** S*****", "******3210", "a***@example.com", "12345", "BADPAN"]
        if n in everything
    ]
    assert leaked == []  # no plaintext (or even masked) PII in logs, audit events or error bodies
    assert "request_id=" in service_logs and "method=PUT path=/profile" in service_logs  # requests ARE logged
    assert "path=/profile/customers" in service_logs and "?" not in service_logs  # ...path only, never the query

    # exact event shapes
    types = [e["event_type"] for e in env.notify.events]
    assert types[:5] == ["PROFILE_CREATED", "PROFILE_UPDATED", "PROFILE_REVEALED", "PROFILE_LOOKUP", "PROFILE_LOOKUP"]
    created, updated, revealed, lookup = env.notify.events[:4]

    def shape(event_type, actor_id, role, summary, data):
        return {
            "event_type": event_type,
            "actor_user_id": actor_id,
            "actor_role": role,
            "entity_type": "USER",
            "entity_id": ALICE_ID,
            "summary": summary,
            "data": data,
            "recipient_user_id": None,
            "notification": None,
        }

    assert created == shape("PROFILE_CREATED", ALICE_ID, "CLIENT", "Client details created", {})
    assert updated == shape("PROFILE_UPDATED", ALICE_ID, "CLIENT", "Client details updated", {})
    revealed_data = {"fields": ["pan", "address"]}
    assert revealed == shape("PROFILE_REVEALED", ALICE_ID, "CLIENT", "Client details revealed", revealed_data)
    lookup_data = {"by": "email", "found": True}
    assert lookup == shape("PROFILE_LOOKUP", ADMIN_ID, "ADMIN", "Customer lookup performed", lookup_data)
    assert env.notify.headers[0]["x-internal-key"] == "test-internal-key" and env.notify.headers[0]["x-request-id"]

    # Notify rejecting or unreachable never changes a response
    baseline = c.get("/profile", headers=ALICE).json()
    env.notify.status = 500
    again = save(env, full_name="Alice Q Sharma")
    assert again.status_code == 200 and again.json() == baseline
    env.notify.raises = True
    assert save(env, full_name="Alice Q Sharma").json() == baseline
    assert c.post("/profile/reveal", json={"fields": ["phone"]}, headers=ALICE).json() == {
        "values": {"phone": PROFILE["phone"]}
    }
    assert c.get("/profile/customers", params={"phone": "9876543210"}, headers=ADMIN).status_code == 200
    created_new = save(env, BOB, full_name="Bob Verma", email="bob@example.com", phone="9123456780")
    assert created_new.status_code == 201
