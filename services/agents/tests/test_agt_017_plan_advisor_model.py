"""AGT-017: the plan advisor with Foundry (04 §10.9): the model's extraction is checked against the message, the
model-written explanation passes the fact guard or is replaced by the template (guard REPLACED); the model sees no ids
and only neutralised text."""

import json

from tests.conftest import ALICE, Env, chat_reply, plan

URL = "/agents/plan-advisor/advice"
MESSAGE = "Car cover of 5 lakh please, my budget is ₹8,000 a year"
EXTRACTED = {"product_type": "AUTO", "desired_coverage_inr": 500_000, "max_annual_budget_inr": 8_000,
             "priorities": []}  # fmt: skip


def test_AGT_017_a_guarded_model_explanation(fenv: Env):
    fenv.world.plans = [plan("Basic Drive")]
    text = "Basic Drive fits your ₹8,000 budget: about ₹6,000 a year, indicative until you get a quote."
    fenv.world.chat = [chat_reply(json.dumps(EXTRACTED)), chat_reply(json.dumps({"explanation": text}))]
    body = fenv.client.post(URL, json={"message": MESSAGE}, headers=ALICE).json()
    assert (body["extractor"], body["explainer"], body["guard"]) == ("foundry", "foundry", "PASSED")
    assert body["explanation"] == text
    explain_input = fenv.world.chat_requests[1]["messages"][1]["content"]
    assert "Basic Drive" in explain_input and fenv.world.plans[0]["id"] not in explain_input


def test_AGT_017_an_invented_amount_is_replaced_by_the_template(fenv: Env):
    fenv.world.plans = [plan("Basic Drive")]
    fenv.world.chat = [chat_reply(json.dumps(EXTRACTED)),
                       chat_reply(json.dumps({"explanation": "Basic Drive costs only ₹999 a year!"}))]  # fmt: skip
    body = fenv.client.post(URL, json={"message": MESSAGE}, headers=ALICE).json()
    assert (body["explainer"], body["guard"]) == ("template", "REPLACED")
    assert body["explanation"].startswith("The best match is Basic Drive at about ₹6,000 a year")


def test_AGT_017_the_model_cannot_invent_requirements(fenv: Env):
    fenv.world.plans = [plan("Basic Drive")]
    invented = {**EXTRACTED, "desired_coverage_inr": 900_000}
    fenv.world.chat = [chat_reply(json.dumps(invented))]
    body = fenv.client.post(URL, json={"message": MESSAGE}, headers=ALICE).json()
    assert body["requirements"] is None and body["missing"] == ["desired_coverage_inr"]
    assert len(fenv.world.chat_requests) == 1  # no recommendation, so nothing to explain
