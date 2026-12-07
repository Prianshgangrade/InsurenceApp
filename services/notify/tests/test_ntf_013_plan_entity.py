"""NTF-013: the PLAN entity type (plan catalog events from Policy, 02 §6/§7) is accepted and read back; unknown ones
are still rejected."""

from tests.conftest import ADMIN, INTERNAL, event_payload

PLAN_ID = "00000000-0000-4000-8000-00000000b001"


def test_NTF_013_plan_events_are_accepted_and_unknown_entity_types_still_rejected(client):
    payload = event_payload(
        event_type="PLAN_CREATED",
        actor_role="ADMIN",
        entity_type="PLAN",
        entity_id=PLAN_ID,
        summary="Plan 'Auto Basic Shield' created",
        data={"product_type": "AUTO"},
    )
    ack = client.post("/internal/events", json=payload, headers=INTERNAL)
    assert ack.status_code == 201

    stored = client.get(f"/audit/events/{ack.json()['audit_event_id']}", headers=ADMIN).json()
    assert stored["entity_type"] == "PLAN" and stored["entity_id"] == PLAN_ID and stored["event_type"] == "PLAN_CREATED"
    listed = client.get(f"/audit/events?entity_type=PLAN&entity_id={PLAN_ID}", headers=ADMIN).json()
    assert listed["total"] == 1

    bad = client.post("/internal/events", json={**payload, "entity_type": "PRODUCT"}, headers=INTERNAL)
    assert bad.status_code == 422 and bad.json()["error"]["code"] == "VALIDATION_ERROR"
