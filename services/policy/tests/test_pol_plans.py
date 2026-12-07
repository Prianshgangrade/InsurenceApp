# ruff: noqa: E501
"""POL-020 ... POL-024: plan catalog and recommendation (02 section 2.1, 03 section 2, 04 section 7). One test each."""

import re
import uuid
from datetime import UTC, datetime
from typing import Any

from app.domain.plans import recommend
from app.repo.postgres import PLANS_SQL, migration_statements
from app.seed_plans import SEED_PLANS, TAG_VOCABULARY, seed
from tests.conftest import ADMIN, ADMIN_ID, ALICE, INTERNAL, assert_error
from tests.fakes import InMemoryRepository

AT = datetime(2026, 12, 1, 10, 0, 0, tzinfo=UTC)


def plan_body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "product_type": "AUTO",
        "name": "Auto Test Plan",
        "tagline": "A plan for tests",
        "description": "Used by the test-suite",
        "min_coverage_inr": 100_000,
        "max_coverage_inr": 1_000_000,
        "indicative_rate_bps": 100,
        "benefits": ["Own damage cover", "Theft cover"],
        "exclusions": ["Racing damage"],
        "tags": ["budget", "cashless"],
    }
    body.update(overrides)
    return body


def make_plan(client, headers: dict[str, str] = ADMIN, **overrides: Any) -> dict:
    response = client.post("/plans", json=plan_body(**overrides), headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def row(name: str, *, rate: int = 100, tags: list[str] | None = None, benefits: int = 2, lo: int = 100_000,
        hi: int = 1_000_000, product: str = "AUTO", status: str = "ACTIVE") -> dict[str, Any]:  # fmt: skip
    """A stored plan row (what the repository returns) for the pure recommend() tests."""
    return {
        "id": str(uuid.uuid5(uuid.NAMESPACE_DNS, name)), "product_type": product, "name": name, "tagline": "", "description": "",
        "min_coverage_inr": lo, "max_coverage_inr": hi, "indicative_rate_bps": rate,
        "benefits": [f"Benefit number {i}" for i in range(benefits)], "exclusions": [], "tags": tags or [],
        "status": status, "created_at": AT, "updated_at": AT,
    }  # fmt: skip


def req(**overrides: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"product_type": "AUTO", "desired_coverage_inr": 500_000, "max_annual_budget_inr": None,
                           "priorities": []}  # fmt: skip
    out.update(overrides)
    return out


def top(plans: list[dict[str, Any]], **requirement: Any) -> dict[str, Any]:
    return recommend(req(**requirement), plans)["recommendations"][0]


# ------------------------------------------------------------------------------------------------------ POL-020
def test_POL_020_create_read_list_search_rbac_validation_uniqueness(client):
    # create + read
    plan = make_plan(client, name="Auto Saver", tagline="Cheap and cheerful cover", tags=["budget", "theft-protection"])
    assert set(plan) == {
        "id", "product_type", "name", "tagline", "description", "min_coverage_inr", "max_coverage_inr",
        "indicative_rate_bps", "benefits", "exclusions", "tags", "status", "created_at", "updated_at",
    }  # fmt: skip
    assert plan["status"] == "ACTIVE" and plan["created_at"] == plan["updated_at"]
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", plan["created_at"])
    for headers in (ADMIN, ALICE):
        assert client.get(f"/plans/{plan['id']}", headers=headers).json() == plan
    assert_error(client.get(f"/plans/{uuid.uuid4()}", headers=ADMIN), 404, "NOT_FOUND")
    assert client.get("/plans/not-a-uuid", headers=ADMIN).status_code == 422

    # list + search (q over name / tagline / description / tags, tag, product_type; filters combine with AND)
    health = make_plan(client, product_type="HEALTH", name="Health Family Cover", min_coverage_inr=500_000,
                       max_coverage_inr=5_000_000, description="Floater for parents and kids", tags=["family", "cashless"])  # fmt: skip
    home = make_plan(client, product_type="HOME", name="Home Flood Guard", min_coverage_inr=2_000_000,
                     max_coverage_inr=30_000_000, tags=["flood-cover"])  # fmt: skip

    def ids(query: str, headers: dict[str, str] = ALICE) -> list[str]:
        response = client.get(f"/plans?{query}", headers=headers)
        assert response.status_code == 200, response.text
        return [p["id"] for p in response.json()["items"]]

    assert ids("") == [home["id"], health["id"], plan["id"]]  # newest first
    assert ids("q=CHEAP") == [plan["id"]]  # tagline, case-insensitive
    assert ids("q=floater") == [health["id"]]  # description
    assert ids("q=guard") == [home["id"]]  # name
    assert ids("q=theft-prot") == [plan["id"]]  # tag substring
    assert ids("q=100%25") == []  # % is literal, not a wildcard
    assert ids("tag=cashless") == [health["id"]]
    assert ids("tag=CASHLESS") == [health["id"]]
    assert ids("tag=budget") == [plan["id"]]
    assert ids("product_type=HEALTH") == [health["id"]]
    assert ids("tag=budget&product_type=AUTO") == [plan["id"]]
    assert ids("tag=budget&product_type=HOME") == []
    assert ids("q=cover&tag=family") == [health["id"]]

    # pagination (newest first, stable) and parameter validation
    page = client.get("/plans?page_size=2&page=2", headers=ALICE).json()
    assert (page["page"], page["page_size"], page["total"]) == (2, 2, 3) and [p["id"] for p in page["items"]] == [
        plan["id"]
    ]
    for bad in ("page_size=0", "page_size=101", "page=0", "product_type=BOAT", "status=GONE"):
        assert client.get(f"/plans?{bad}", headers=ADMIN).status_code == 422

    # RBAC: CLIENT cannot write (403 beats 422); no identity -> 401; CLIENT sees ACTIVE only; ADMIN sees all
    assert_error(client.post("/plans", json=plan_body(), headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.post("/plans", json={"junk": True}, headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.put(f"/plans/{plan['id']}", json=plan_body(), headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.post(f"/plans/{plan['id']}/archive", headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.post(f"/plans/{plan['id']}/restore", headers=ALICE), 403, "FORBIDDEN")
    assert_error(client.get("/plans", headers=INTERNAL), 401, "UNAUTHENTICATED")
    assert client.post(f"/plans/{plan['id']}/archive", headers=ADMIN).status_code == 200
    assert plan["id"] not in ids("", ALICE) and plan["id"] not in ids(
        "status=ARCHIVED", ALICE
    )  # status ignored for CLIENT
    assert_error(client.get(f"/plans/{plan['id']}", headers=ALICE), 404, "NOT_FOUND")  # archived is 404 to a CLIENT
    assert client.get(f"/plans/{plan['id']}", headers=ADMIN).json()["status"] == "ARCHIVED"
    assert ids("", ADMIN) == [home["id"], health["id"], plan["id"]]
    assert ids("status=ARCHIVED", ADMIN) == [plan["id"]] and ids("status=ACTIVE", ADMIN) == [home["id"], health["id"]]

    # validation -> 422 VALIDATION_ERROR with a field in details
    def issue(body: dict[str, Any]) -> dict[str, str]:
        response = client.post("/plans", json=body, headers=ADMIN)
        error = assert_error(response, 422, "VALIDATION_ERROR")
        return error["details"][0]

    assert issue({**plan_body(name="Unknown"), "extra": 1}) == {"field": "extra", "issue": "unknown field"}
    missing = plan_body(name="Missing")
    del missing["tags"]
    assert issue(missing) == {"field": "tags", "issue": "required"}
    assert (
        issue(plan_body(name="Inverted", min_coverage_inr=500_000, max_coverage_inr=400_000))["field"]
        == "min_coverage_inr"
    )
    assert (
        issue(plan_body(name="Equal", min_coverage_inr=500_000, max_coverage_inr=500_000))["field"]
        == "min_coverage_inr"
    )
    assert (
        issue(plan_body(name="Too big", max_coverage_inr=6_000_000))["field"] == "max_coverage_inr"
    )  # AUTO max 50 lakh
    assert issue(plan_body(name="Too small", min_coverage_inr=50_000))["field"] == "min_coverage_inr"  # AUTO min 1 lakh
    assert (
        issue(plan_body(product_type="HOME", name="Home small", min_coverage_inr=500_000))["field"]
        == "min_coverage_inr"
    )
    assert issue(plan_body(name="Rate low", indicative_rate_bps=9))["field"] == "indicative_rate_bps"
    assert issue(plan_body(name="Rate high", indicative_rate_bps=2001))["field"] == "indicative_rate_bps"
    assert issue(plan_body(name="Rate float", indicative_rate_bps=100.5))["field"] == "indicative_rate_bps"
    assert issue(plan_body(name="Bool int", min_coverage_inr=True))["field"] == "min_coverage_inr"
    assert issue(plan_body(name="Money float", max_coverage_inr=900_000.5))["field"] == "max_coverage_inr"
    assert issue(plan_body(name="Bad product", product_type="BOAT"))["field"] == "product_type"
    for bad_name in ("ab", "x" * 81):
        assert issue(plan_body(name=bad_name))["field"] == "name"
    for tags in (["Bad Tag"], ["a"], ["x" * 25], ["budget", "budget"], [f"tag-{i}" for i in range(9)]):
        assert issue(plan_body(name="Tags", tags=tags))["field"].startswith("tags")
    assert issue(plan_body(name="Short benefit", benefits=["ab"]))["field"].startswith("benefits")
    assert issue(plan_body(name="Many benefits", benefits=[f"Benefit {i}" for i in range(13)]))["field"] == "benefits"
    assert (
        issue(plan_body(name="Many exclusions", exclusions=[f"Exclusion {i}" for i in range(13)]))["field"]
        == "exclusions"
    )
    assert issue(plan_body(name="Long tagline", tagline="x" * 121))["field"] == "tagline"
    assert issue(plan_body(name="Long text", description="x" * 1001))["field"] == "description"
    malformed = client.post("/plans", content="{bad", headers={**ADMIN, "Content-Type": "application/json"})
    assert_error(malformed, 400, "BAD_REQUEST")
    assert client.get("/plans", headers=ADMIN).json()["total"] == 3  # nothing invalid was stored

    # uniqueness per product, case-insensitive, also on rename
    assert_error(client.post("/plans", json=plan_body(name="AUTO SAVER"), headers=ADMIN), 409, "PLAN_NAME_TAKEN")
    other = make_plan(
        client, product_type="HEALTH", name="Auto Saver", min_coverage_inr=500_000, max_coverage_inr=5_000_000
    )
    assert other["product_type"] == "HEALTH"  # the same name under another product is fine
    renamed = plan_body(
        product_type="HEALTH", name="health family cover", min_coverage_inr=500_000, max_coverage_inr=5_000_000
    )
    assert_error(client.put(f"/plans/{other['id']}", json=renamed, headers=ADMIN), 409, "PLAN_NAME_TAKEN")
    own = {**renamed, "name": "AUTO SAVER"}  # case change of its own name is not a conflict
    assert client.put(f"/plans/{other['id']}", json=own, headers=ADMIN).json()["name"] == "AUTO SAVER"
    moved = plan_body(
        name="Health Family Cover"
    )  # moving AUTO "Auto Saver" is not blocked, but a clash in the target is
    assert_error(client.put(f"/plans/{plan['id']}", json={**moved, "product_type": "HEALTH", "min_coverage_inr": 500_000,
                                                          "max_coverage_inr": 5_000_000}, headers=ADMIN), 409, "PLAN_NAME_TAKEN")  # fmt: skip


# ------------------------------------------------------------------------------------------------------ POL-021
def test_POL_021_update_archive_restore_are_idempotent(client):
    plan = make_plan(client, name="Auto Editable")
    events = client.peers.notify

    updated = client.put(f"/plans/{plan['id']}", json=plan_body(name="Auto Editable", tagline="New tagline",
                                                                 indicative_rate_bps=150, tags=["premium"]), headers=ADMIN)  # fmt: skip
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert (body["tagline"], body["indicative_rate_bps"], body["tags"], body["status"]) == (
        "New tagline",
        150,
        ["premium"],
        "ACTIVE",
    )
    assert body["created_at"] == plan["created_at"] and body["updated_at"] > plan["updated_at"]
    assert len(events.of_type("PLAN_UPDATED")) == 1

    again = client.put(f"/plans/{plan['id']}", json=plan_body(name="Auto Editable", tagline="New tagline",
                                                              indicative_rate_bps=150, tags=["premium"]), headers=ADMIN)  # fmt: skip
    assert again.json() == body  # identical replay: unchanged (updated_at too) ...
    assert len(events.of_type("PLAN_UPDATED")) == 1  # ... and no second event
    assert_error(client.put(f"/plans/{uuid.uuid4()}", json=plan_body(), headers=ADMIN), 404, "NOT_FOUND")
    assert (
        client.put(f"/plans/{plan['id']}", json={**plan_body(), "min_coverage_inr": 9}, headers=ADMIN).status_code
        == 422
    )

    archived = client.post(f"/plans/{plan['id']}/archive", headers=ADMIN)
    assert archived.status_code == 200 and archived.json()["status"] == "ARCHIVED"
    assert len(events.of_type("PLAN_ARCHIVED")) == 1
    replay = client.post(f"/plans/{plan['id']}/archive", json={}, headers=ADMIN)  # `{}` body is fine too
    assert replay.status_code == 200 and replay.json() == archived.json()
    assert len(events.of_type("PLAN_ARCHIVED")) == 1  # no event on a replay

    edited = client.put(
        f"/plans/{plan['id']}", json=plan_body(name="Auto Editable", tagline="Edited while archived"), headers=ADMIN
    )
    assert edited.json()["status"] == "ARCHIVED"  # editing never changes the status

    restored = client.post(f"/plans/{plan['id']}/restore", headers=ADMIN)
    assert restored.status_code == 200 and restored.json()["status"] == "ACTIVE"
    assert len(events.of_type("PLAN_RESTORED")) == 1
    assert client.post(f"/plans/{plan['id']}/restore", headers=ADMIN).json() == restored.json()
    assert len(events.of_type("PLAN_RESTORED")) == 1
    for action in ("archive", "restore"):
        assert_error(client.post(f"/plans/{uuid.uuid4()}/{action}", headers=ADMIN), 404, "NOT_FOUND")
    bad = client.post(
        f"/plans/{plan['id']}/archive", content="{bad", headers={**ADMIN, "Content-Type": "application/json"}
    )
    assert_error(bad, 400, "BAD_REQUEST")


# ------------------------------------------------------------------------------------------------------ POL-022
def test_POL_022_recommendation_scoring_ordering_and_endpoint(client):
    plan = row("Plan A", rate=100, tags=["budget", "cashless"])  # premium on Rs 5,00,000 = 5,000

    # budget points: none 15 / within 30 / over by <= 20% 12 / over by more 0 (coverage 40, priorities none 10, benefits 2)
    r = top([plan])
    assert (r["score"], r["within_budget"], r["budget_over_pct"], r["indicative_annual_premium_inr"]) == (
        67,
        None,
        None,
        5_000,
    )
    assert r["score_breakdown"] == {"coverage": 40, "budget": 15, "priorities": 10, "benefits": 2}
    r = top([plan], max_annual_budget_inr=5_000)
    assert (r["score"], r["within_budget"], r["budget_over_pct"]) == (82, True, 0)
    r = top([plan], max_annual_budget_inr=10_000)
    assert (r["score"], r["within_budget"], r["budget_over_pct"]) == (82, True, 0)
    r = top([plan], max_annual_budget_inr=4_500)  # 5,000 <= 4,500 * 1.2 = 5,400 -> near; over by ceil(11.11) = 12 %
    assert (r["score"], r["within_budget"], r["budget_over_pct"]) == (64, False, 12)
    r = top([plan], max_annual_budget_inr=4_166)  # 500,000 <= 4,166 * 120 = 499,920? no -> far
    assert (r["score"], r["budget_over_pct"]) == (52, 21)
    r = top([plan], max_annual_budget_inr=4_167)  # 500,000 <= 500,040 -> still near (exactly the 20% edge region)
    assert (r["score"], r["budget_over_pct"]) == (64, 20)
    r = top([plan], max_annual_budget_inr=4_000)
    assert (r["score"], r["within_budget"], r["budget_over_pct"]) == (52, False, 25)

    # priorities: none 10 / 20 * matched // len ; duplicates collapse ; matched_tags in priority order
    assert top([plan], priorities=["budget"])["score"] == 40 + 15 + 20 + 2
    assert top([plan], priorities=["budget", "family"])["score_breakdown"]["priorities"] == 10
    assert top([plan], priorities=["family"])["score_breakdown"]["priorities"] == 0
    assert top([plan], priorities=["budget", "budget"])["score_breakdown"]["priorities"] == 20
    r = top([plan], priorities=["cashless", "budget", "family"])
    assert (r["score_breakdown"]["priorities"], r["matched_tags"]) == (13, ["cashless", "budget"])  # 20 * 2 // 3

    # benefits: min(10, count)
    assert top([row("Many", benefits=12)])["score_breakdown"]["benefits"] == 10
    assert top([row("None", benefits=0)])["score_breakdown"]["benefits"] == 0

    # premium rounds half up: 1,00,500 * 10 bps = 100.5 -> 101 ; 1,00,499 -> 100
    assert top([row("Round", rate=10)], desired_coverage_inr=100_500)["indicative_annual_premium_inr"] == 101
    assert top([row("Round", rate=10)], desired_coverage_inr=100_499)["indicative_annual_premium_inr"] == 100

    # eligibility: coverage range inclusive, ACTIVE only, same product only; none -> [] / null
    edges = [row("Edge", lo=500_000, hi=500_000 + 1), row("Edge hi", lo=1, hi=500_000)]
    assert len(recommend(req(), edges)["recommendations"]) == 2
    assert recommend(req(desired_coverage_inr=2_000_000), [plan]) == {"recommendations": [], "best_plan_id": None}
    assert recommend(req(), [row("Gone", status="ARCHIVED"), row("Other", product="HEALTH")]) == {
        "recommendations": [], "best_plan_id": None,
    }  # fmt: skip

    # order: score desc, then premium asc, then name asc (case-insensitive); at most 5; best_plan_id = first
    pricey, cheap = row("X pricey", rate=200, benefits=3), row("Y cheap", rate=100, benefits=3)
    assert [r["plan"]["name"] for r in recommend(req(), [pricey, cheap])["recommendations"]] == ["Y cheap", "X pricey"]
    twins = [row("beta", benefits=3), row("Alpha", benefits=3), row("charlie", benefits=3)]
    assert [r["plan"]["name"] for r in recommend(req(), twins)["recommendations"]] == ["Alpha", "beta", "charlie"]
    seven = [row(f"Plan {i}", rate=100 + i, benefits=i) for i in range(7)]
    result = recommend(req(), seven)
    assert len(result["recommendations"]) == 5 and result["best_plan_id"] == result["recommendations"][0]["plan"]["id"]
    assert [r["score"] for r in result["recommendations"]] == sorted(
        (r["score"] for r in result["recommendations"]), reverse=True
    )

    # endpoint: CLIENT and ADMIN allowed, archived excluded, route not shadowed by /plans/{id}
    cheap_plan = make_plan(client, name="Cheap Auto", indicative_rate_bps=80, tags=["budget"])
    make_plan(
        client,
        name="Rich Auto",
        indicative_rate_bps=200,
        tags=["premium"],
        benefits=[f"Benefit {i}" for i in range(10)],
    )
    gone = make_plan(client, name="Retired Auto", indicative_rate_bps=10, tags=["budget"])
    client.post(f"/plans/{gone['id']}/archive", headers=ADMIN)
    body = {
        "product_type": "AUTO",
        "desired_coverage_inr": 500_000,
        "max_annual_budget_inr": 5_000,
        "priorities": ["budget"],
    }
    for headers in (ALICE, ADMIN):
        response = client.post("/plans/recommend", json=body, headers=headers)
        assert response.status_code == 200, response.text
        result = response.json()
        assert set(result) == {"recommendations", "best_plan_id"}
        assert [r["plan"]["name"] for r in result["recommendations"]] == [
            "Cheap Auto",
            "Rich Auto",
        ]  # archived plan absent
        best = result["recommendations"][0]
        assert result["best_plan_id"] == cheap_plan["id"] == best["plan"]["id"]
        assert (best["score"], best["indicative_annual_premium_inr"], best["within_budget"]) == (
            40 + 30 + 20 + 2,
            4_000,
            True,
        )
        assert set(best) == {"plan", "score", "indicative_annual_premium_inr", "within_budget", "budget_over_pct", "matched_tags",
                             "score_breakdown"}  # fmt: skip
    nothing = client.post("/plans/recommend", json={**body, "desired_coverage_inr": 4_000_000}, headers=ALICE)
    assert nothing.json() == {"recommendations": [], "best_plan_id": None}
    minimal = client.post(
        "/plans/recommend", json={"product_type": "AUTO", "desired_coverage_inr": 500_000}, headers=ALICE
    )
    assert minimal.status_code == 200 and minimal.json()["recommendations"][0]["within_budget"] is None

    # requirements validation
    def bad(payload: dict[str, Any]) -> dict[str, str]:
        return assert_error(client.post("/plans/recommend", json=payload, headers=ALICE), 422, "VALIDATION_ERROR")[
            "details"
        ][0]

    assert bad({**body, "extra": 1})["issue"] == "unknown field"
    assert bad({**body, "desired_coverage_inr": 50_000})["field"] == "desired_coverage_inr"  # below the AUTO range
    assert bad({**body, "desired_coverage_inr": 5_000_001})["field"] == "desired_coverage_inr"
    assert bad({**body, "max_annual_budget_inr": 0})["field"] == "max_annual_budget_inr"
    assert bad({**body, "priorities": ["Budget"]})["field"].startswith("priorities")
    assert bad({**body, "priorities": ["aa", "bb", "cc", "dd", "ee", "ff"]})["field"] == "priorities"
    assert bad({**body, "product_type": "BOAT"})["field"] == "product_type"
    assert bad({"desired_coverage_inr": 500_000})["field"] == "product_type"
    assert bad({**body, "desired_coverage_inr": True})["field"] == "desired_coverage_inr"
    assert_error(client.post("/plans/recommend", headers=ALICE), 422, "VALIDATION_ERROR")  # body required
    assert_error(client.post("/plans/recommend", json=body, headers=INTERNAL), 401, "UNAUTHENTICATED")


# ------------------------------------------------------------------------------------------------------ POL-023
def test_POL_023_plan_events_go_to_notify_best_effort(client):
    notify = client.peers.notify
    plan = make_plan(client, name="Eventful Plan")
    (created,) = notify.of_type("PLAN_CREATED")
    assert created == {
        "event_type": "PLAN_CREATED", "actor_user_id": ADMIN_ID, "actor_role": "ADMIN", "entity_type": "PLAN",
        "entity_id": plan["id"], "summary": "Plan 'Eventful Plan' created", "data": {"product_type": "AUTO"},
        "recipient_user_id": None, "notification": None,
    }  # fmt: skip
    request = next(r for r in notify.requests if b"PLAN_CREATED" in r.content)
    assert request.headers["x-internal-key"] and request.headers["x-request-id"]

    client.put(f"/plans/{plan['id']}", json=plan_body(name="Eventful Plan", tagline="changed"), headers=ADMIN)
    client.post(f"/plans/{plan['id']}/archive", headers=ADMIN)
    client.post(f"/plans/{plan['id']}/restore", headers=ADMIN)
    assert [e["event_type"] for e in notify.events] == [
        "PLAN_CREATED",
        "PLAN_UPDATED",
        "PLAN_ARCHIVED",
        "PLAN_RESTORED",
    ]
    assert [e["summary"] for e in notify.events[1:]] == [
        "Plan 'Eventful Plan' updated", "Plan 'Eventful Plan' archived", "Plan 'Eventful Plan' restored",
    ]  # fmt: skip
    assert all(e["entity_id"] == plan["id"] and e["data"] == {"product_type": "AUTO"} for e in notify.events)

    # nothing is emitted for reads, replays, rejected writes or recommendations
    before = len(notify.events)
    client.get("/plans", headers=ALICE)
    client.put(f"/plans/{plan['id']}", json=plan_body(name="Eventful Plan", tagline="changed"), headers=ADMIN)
    client.post(f"/plans/{plan['id']}/restore", headers=ADMIN)
    client.post("/plans", json=plan_body(name="eventful plan"), headers=ADMIN)  # 409
    client.post("/plans", json={"x": 1}, headers=ADMIN)  # 422
    client.post("/plans/recommend", json={"product_type": "AUTO", "desired_coverage_inr": 500_000}, headers=ALICE)
    assert len(notify.events) == before

    # Notify down / failing never changes the primary response (BEST-EFFORT)
    for mode in ("down", "timeout", "error500", "garbage"):
        notify.mode = mode
        created = client.post("/plans", json=plan_body(name=f"Plan while notify {mode}"), headers=ADMIN)
        assert created.status_code == 201, (mode, created.text)
        assert client.post(f"/plans/{created.json()['id']}/archive", headers=ADMIN).json()["status"] == "ARCHIVED"
    notify.mode = "ok"


# ------------------------------------------------------------------------------------------------------ POL-024
def test_POL_024_seed_loads_fifteen_valid_plans_idempotently(client):
    assert PLANS_SQL.name == "002_plans.sql"
    statements = migration_statements(PLANS_SQL.read_text(encoding="utf-8"))
    assert len(statements) == 3 and all(
        "IF NOT EXISTS" in s for s in statements
    )  # idempotent, applied independently of 001
    assert "CHECK (min_coverage_inr < max_coverage_inr)" in statements[0] and "lower(name)" in statements[1]

    repo = InMemoryRepository()
    assert seed(repo, AT) == (15, 0)
    assert seed(repo, AT) == (0, 15)  # second run adds nothing
    assert len(repo.plans) == 15 and all(p["status"] == "ACTIVE" for p in repo.plans.values())
    by_product = {p: sum(1 for r in repo.plans.values() if r["product_type"] == p) for p in ("AUTO", "HEALTH", "HOME")}
    assert by_product == {"AUTO": 5, "HEALTH": 5, "HOME": 5}

    # every seed plan passes exactly the validation POST /plans applies (through the real API), and the tag vocabulary holds
    for data in SEED_PLANS:
        assert 2 <= len(data["tags"]) <= 5 and set(data["tags"]) <= TAG_VOCABULARY, data["name"]
        response = client.post("/plans", json=data, headers=ADMIN)
        assert response.status_code == 201, (data["name"], response.text)
    assert client.get("/plans?page_size=100", headers=ALICE).json()["total"] == 15
    assert (
        set().union(*(set(d["tags"]) for d in SEED_PLANS)) == TAG_VOCABULARY and len(TAG_VOCABULARY) == 14
    )  # all used

    # recommend() over the seed gives sensible answers
    plans = list(repo.plans.values())
    young = recommend(
        req(desired_coverage_inr=600_000, max_annual_budget_inr=9_000, priorities=["young-drivers", "budget"]), plans
    )
    assert young["recommendations"][0]["plan"]["name"] == "Young Driver Secure"
    assert young["recommendations"][0]["matched_tags"] == ["young-drivers", "budget"]
    family = recommend(
        req(product_type="HEALTH", desired_coverage_inr=1_000_000, priorities=["family", "maternity"]), plans
    )
    assert family["recommendations"][0]["plan"]["name"] == "Family Floater Gold"
    senior = recommend(
        req(product_type="HEALTH", desired_coverage_inr=1_000_000, priorities=["senior-friendly"]), plans
    )
    assert senior["recommendations"][0]["plan"]["name"] == "Senior Shield"
    flood = recommend(
        req(product_type="HOME", desired_coverage_inr=5_000_000, priorities=["flood-cover", "premium"]), plans
    )
    assert flood["recommendations"][0]["plan"]["name"] == "Home Premium Elite"
    for requirement in (req(), req(product_type="HEALTH", desired_coverage_inr=1_000_000),
                        req(product_type="HOME", desired_coverage_inr=3_000_000)):  # fmt: skip
        result = recommend(requirement, plans)
        assert 2 <= len(result["recommendations"]) <= 5 and result["best_plan_id"]
    assert (
        recommend(req(desired_coverage_inr=5_000_000), plans)["recommendations"][0]["plan"]["name"]
        == "Auto Zero Dep Premium"
    )
