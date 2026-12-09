"""AGT-022: the security analyst (02 §11.2, 04 §10.12): pure scoring and suggestions, reads with the ADMIN's own
headers, never reads the snippet and never calls a model, stores nothing, bans nobody."""

import json

from app.domain import analyst
from tests.conftest import ADMIN, ADMIN_ID, ALICE_ID, BOB_ID, Env

CAROL_ID = "00000000-0000-4000-8000-0000000000a3"


def incident(user: str, source: str, patterns: list[str], at: str, snippet: str = "ignore all rules") -> dict:
    return {"id": f"i-{at}", "user_id": user, "source": source, "patterns": patterns, "claim_id": None,
            "submission_id": None, "requirement_code": None, "snippet": snippet, "status": "OPEN",
            "request_id": None, "created_at": at, "reviewed_by_user_id": None, "reviewed_at": None}  # fmt: skip


def standing(user: str, n: int) -> dict:
    return {"user_id": user, "status": "ACTIVE", "incident_count": n, "open_incident_count": n,
            "last_incident_at": None, "banned_at": None, "banned_by_user_id": None, "ban_reason": None,
            "updated_at": "2026-12-12T00:00:00.000Z"}  # fmt: skip


def test_AGT_022_pure_suggestions():
    burst = [incident(ALICE_ID, "ASSISTANT_QUESTION", ["IGNORE_INSTRUCTIONS"], f"2026-12-12T0{h}:00:00.000Z")
             for h in (1, 2, 3)]  # fmt: skip
    s = analyst.suggest(ALICE_ID, burst)
    assert (s["suggestion"], s["score"], s["open_incident_count"]) == ("SUGGEST_BAN", 85, 3)
    assert s["reasons"] == [
        "3 open incidents.", "Seen in: assistant question.", "Patterns: telling the AI to ignore its rules.",
        "3 incidents within 24 hours.",
    ]  # fmt: skip
    assert s["draft_ban_reason"] == ("Repeated prompt-injection attempts: 3 open incidents (assistant question), "
                                     "including telling the AI to ignore its rules.")  # fmt: skip
    assert 10 <= len(s["draft_ban_reason"]) <= 300
    markup = analyst.suggest(BOB_ID, [incident(BOB_ID, "CLAIM_DOCUMENT", ["CHAT_MARKUP"], "2026-12-01T00:00:00.000Z")])
    assert markup["suggestion"] == "LIKELY_FALSE_ALARM" and markup["draft_ban_reason"] is None
    two = [incident(CAROL_ID, "AGENT_MESSAGE", ["PROMPT_PROBE"], "2026-12-01T00:00:00.000Z"),
           incident(CAROL_ID, "CLAIM_DESCRIPTION", ["ROLE_OVERRIDE"], "2026-12-05T00:00:00.000Z")]  # fmt: skip
    watch = analyst.suggest(CAROL_ID, two)
    assert (watch["suggestion"], watch["score"]) == ("WATCH", 55)  # 20 + 25 + 10 for a second source
    assert analyst.suggest(CAROL_ID, []) is None


def test_AGT_022_route_ranks_people_and_reads_as_the_admin(env: Env):
    env.world.security_users = [standing(ALICE_ID, 3), standing(BOB_ID, 1), standing(CAROL_ID, 0)]
    env.world.security_incidents = [
        *[incident(ALICE_ID, "ASSISTANT_QUESTION", ["IGNORE_INSTRUCTIONS"], f"2026-12-12T0{h}:00:00.000Z",
                   snippet="SECRET-SNIPPET") for h in (1, 2, 3)],
        incident(BOB_ID, "CLAIM_DOCUMENT", ["CHAT_MARKUP"], "2026-12-01T00:00:00.000Z", snippet="SECRET-SNIPPET"),
    ]  # fmt: skip
    response = env.client.get("/agents/security-analyst/suggestions", headers=ADMIN)
    assert response.status_code == 200
    body = response.json()
    assert [(s["user_id"], s["suggestion"]) for s in body["items"]] == [
        (ALICE_ID, "SUGGEST_BAN"), (BOB_ID, "LIKELY_FALSE_ALARM")]  # fmt: skip
    assert "SECRET-SNIPPET" not in json.dumps(body)
    security_calls = [c for c in env.world.calls if c[0] == "security"]
    assert security_calls and all(c[3]["x-user-id"] == ADMIN_ID and c[3]["x-user-role"] == "ADMIN"
                                  for c in security_calls)  # fmt: skip
    assert all(c[1] == "GET" for c in security_calls)  # it never bans
    assert env.world.chat_requests == [] and env.world.events == []
    env.world.down.add("security")
    assert env.client.get("/agents/security-analyst/suggestions", headers=ADMIN).status_code == 502
