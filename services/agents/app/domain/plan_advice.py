"""The plan advisor's rules (04 §10.9). Pure: rule extraction, the check of the model's extraction, requirements and
the fixed explanations."""

import re
from typing import Any

from app.domain.facts import inr
from app.domain.reading import Amount, amount_values, product_of, read_amounts

PRODUCTS = ("AUTO", "HEALTH", "HOME")
RANGES = {"AUTO": (100_000, 5_000_000), "HEALTH": (300_000, 10_000_000), "HOME": (1_000_000, 50_000_000)}  # 04 §1.1
BUDGET_RE = re.compile(r"budget|premium|per year|a year|annually|afford", re.IGNORECASE)
BUDGET_WINDOW = 25
MAX_PRIORITIES = 5

ASK_PRODUCT = "Tell me which kind of insurance you need (car, health or home)."
ASK_COVERAGE = "Tell me how much cover you want, for example ₹5,00,000."
NO_MATCH = "No plan matches that cover right now. Try a different amount."


def _tag_in(tag: str, lower: str) -> bool:
    words = re.escape(tag).replace(r"\-", r"[- ]")
    return re.search(rf"\b{words}\b", lower) is not None


def extract_rules(message: str, product_type: str | None, known_tags: list[str]) -> dict[str, Any]:
    amounts = read_amounts(message)
    budget_spans = [m.span() for m in BUDGET_RE.finditer(message)]

    def distance(a: Amount) -> int:
        """Characters between the amount and the nearest budget word (0 when they touch)."""
        return min((max(s - a.end, a.start - e, 0) for s, e in budget_spans), default=BUDGET_WINDOW + 1)

    near = [a for a in amounts if distance(a) <= BUDGET_WINDOW]
    budget = min(near, key=distance) if near else None
    others = [a.value for a in amounts if a is not budget]
    lower = message.lower()
    return {
        "product_type": product_type or product_of(message),
        "desired_coverage_inr": max(others, default=None),
        "max_annual_budget_inr": budget.value if budget else None,
        "priorities": [t for t in known_tags if _tag_in(t, lower)][:MAX_PRIORITIES],
    }


def check_model(raw: dict[str, Any], message: str, product_type: str | None, known_tags: list[str]) -> dict[str, Any]:
    seen = amount_values(message)

    def amount(key: str) -> int | None:
        v = raw.get(key)
        return v if isinstance(v, int) and not isinstance(v, bool) and v in seen else None

    priorities = raw.get("priorities") if isinstance(raw.get("priorities"), list) else []
    tags = [t.lower() for t in priorities if isinstance(t, str) and t.lower() in known_tags]
    return {
        "product_type": product_type or (raw.get("product_type") if raw.get("product_type") in PRODUCTS else None),
        "desired_coverage_inr": amount("desired_coverage_inr"),
        "max_annual_budget_inr": amount("max_annual_budget_inr"),
        "priorities": list(dict.fromkeys(tags))[:MAX_PRIORITIES],
    }


def requirements(extracted: dict[str, Any]) -> tuple[dict[str, Any] | None, list[str]]:
    product = extracted.get("product_type")
    coverage = extracted.get("desired_coverage_inr")
    if product in RANGES and coverage is not None:
        low, high = RANGES[product]
        if not low <= coverage <= high:
            coverage = None
    missing = [f for f, v in (("product_type", product), ("desired_coverage_inr", coverage)) if v is None]
    if missing:
        return None, missing
    req: dict[str, Any] = {"product_type": product, "desired_coverage_inr": coverage}
    if extracted.get("max_annual_budget_inr"):
        req["max_annual_budget_inr"] = extracted["max_annual_budget_inr"]
    if extracted.get("priorities"):
        req["priorities"] = extracted["priorities"]
    return req, []


def missing_text(missing: list[str]) -> str:
    return " ".join(ASK_PRODUCT if f == "product_type" else ASK_COVERAGE for f in missing)


def template_explanation(result: dict[str, Any]) -> str:
    recs = result.get("recommendations") or []
    if not recs:
        return NO_MATCH
    best = recs[0]
    lines = [
        f"The best match is {best['plan']['name']} at about {inr(best['indicative_annual_premium_inr'])} a year "
        "(indicative; the real price comes from a quote)."
    ]
    for r in recs[1:3]:
        premium = inr(r["indicative_annual_premium_inr"])
        lines.append(f"Also worth a look: {r['plan']['name']} at about {premium} a year.")
    return "\n".join(lines)


def projection(result: dict[str, Any], req: dict[str, Any]) -> dict[str, Any]:
    """What the explaining model sees: the top 3 plans, nothing else (no ids)."""
    return {
        "requirements": req,
        "plans": [
            {
                "name": r["plan"]["name"],
                "indicative_annual_premium_inr": r["indicative_annual_premium_inr"],
                "within_budget": r["within_budget"],
                "budget_over_pct": r["budget_over_pct"],
                "matched_tags": r["matched_tags"],
                "score": r["score"],
                "benefits": r["plan"].get("benefits", [])[:5],
            }
            for r in (result.get("recommendations") or [])[:3]
        ],
    }
