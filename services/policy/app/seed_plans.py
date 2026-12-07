"""`python -m app.seed_plans` - load 15 dummy plans (5 per product) into the plan catalog. Idempotent: a plan whose
(product_type, lower(name)) already exists is skipped. Goes through the repository directly (no HTTP, no events).

Reads POLICY_DATABASE_URL from the environment (or .env). Tags come from one shared vocabulary so the recommender has
something to match priorities against."""

import os
import uuid
from datetime import datetime, timedelta
from typing import Any

from app.domain.timeutil import utc_now
from app.repo.base import Repository

TAG_VOCABULARY = frozenset(
    {
        "budget", "comprehensive", "family", "premium", "senior-friendly", "young-drivers", "flood-cover",
        "theft-protection", "zero-depreciation", "cashless", "maternity", "critical-illness", "roadside-assist",
        "long-term",
    }
)  # fmt: skip


def _plan(product: str, name: str, tagline: str, description: str, lo: int, hi: int, rate: int, benefits: list[str],
          exclusions: list[str], tags: list[str]) -> dict[str, Any]:  # fmt: skip
    return {
        "product_type": product, "name": name, "tagline": tagline, "description": description,
        "min_coverage_inr": lo, "max_coverage_inr": hi, "indicative_rate_bps": rate,
        "benefits": benefits, "exclusions": exclusions, "tags": tags,
    }  # fmt: skip


SEED_PLANS: list[dict[str, Any]] = [
    # ---- AUTO (coverage 1,00,000 .. 50,00,000) ------------------------------------------------------------------
    _plan(
        "AUTO",
        "Auto Saver",
        "Essential car cover at a pocket-friendly price",
        "A no-frills plan for everyday drivers: own-damage and theft cover with a simple claim process.",
        100_000,
        1_000_000,
        85,
        [
            "Own damage from accidents, fire and natural calamities",
            "Theft and total-loss cover",
            "Towing up to 25 km after an accident",
        ],
        ["Wear and tear, tyres and batteries", "Driving under the influence", "Damage while racing"],
        ["budget", "theft-protection"],
    ),  # fmt: skip
    _plan(
        "AUTO",
        "Auto Shield Plus",
        "Comprehensive cover with cashless repairs",
        "Complete protection for your car with cashless repairs at network garages and 24x7 roadside help.",
        300_000,
        2_500_000,
        140,
        [
            "Own damage and third-party liability",
            "Cashless repairs at 5,000+ network garages",
            "24x7 roadside assistance",
            "Personal accident cover for the owner-driver",
        ],
        ["Consequential damage such as engine failure", "Unlicensed driving", "Intentional damage"],
        ["comprehensive", "cashless", "roadside-assist"],
    ),  # fmt: skip
    _plan(
        "AUTO",
        "Auto Zero Dep Premium",
        "Full claim value with no depreciation deduction",
        "Our most complete plan: parts are paid at full value, plus engine protection and a replacement car "
        "during repairs.",
        500_000,
        5_000_000,
        215,
        [
            "Zero depreciation on replaced parts",
            "Engine and gearbox protection",
            "Return-to-invoice on total loss",
            "Replacement car while yours is repaired",
            "24x7 roadside assistance",
        ],
        ["Drunk or drugged driving", "Commercial use of the vehicle"],
        ["premium", "zero-depreciation", "comprehensive", "roadside-assist", "theft-protection"],
    ),  # fmt: skip
    _plan(
        "AUTO",
        "Young Driver Secure",
        "Built for drivers under 25",
        "Affordable cover that rewards careful new drivers, with cashless repairs and no-claim bonus protection.",
        100_000,
        1_200_000,
        120,
        [
            "Cashless repairs at network garages",
            "No-claim bonus protection",
            "Learner-licence driver cover",
            "Own damage from accidents and fire",
        ],
        ["Driving without a valid licence", "Racing and speed testing", "Wear and tear"],
        ["young-drivers", "budget", "cashless"],
    ),  # fmt: skip
    _plan(
        "AUTO",
        "Auto Long Drive Cover",
        "Peace of mind on highways and long trips",
        "Cover tuned for people who drive a lot: extended towing, theft protection and help anywhere in India.",
        200_000,
        3_000_000,
        105,
        [
            "Towing up to 100 km",
            "Theft and total-loss cover",
            "Emergency fuel, flat tyre and key-loss help",
            "Cover valid across India",
        ],
        ["Off-road use", "Damage from overloading"],
        ["long-term", "theft-protection", "roadside-assist"],
    ),  # fmt: skip
    # ---- HEALTH (coverage 3,00,000 .. 1,00,00,000) -------------------------------------------------------------
    _plan(
        "HEALTH",
        "Health Basic Care",
        "Straightforward hospital cover for individuals",
        "Pays for hospital stays and surgery with cashless treatment, at the lowest starting price.",
        300_000,
        1_000_000,
        125,
        [
            "Hospitalisation of 24 hours or more",
            "Pre- and post-hospital expenses for 30 days",
            "Cashless treatment at network hospitals",
            "Day-care procedures",
        ],
        ["Pre-existing conditions for the first 24 months", "Cosmetic surgery", "Dental unless caused by accident"],
        ["budget", "cashless"],
    ),  # fmt: skip
    _plan(
        "HEALTH",
        "Family Floater Gold",
        "One cover for the whole family, with maternity",
        "A shared sum insured for parents and children, including maternity and newborn cover after the waiting "
        "period.",
        500_000,
        5_000_000,
        195,
        [
            "Maternity and newborn cover",
            "Cashless treatment at network hospitals",
            "Annual health check-up",
            "Ambulance charges",
            "Restoration of the sum insured once a year",
        ],
        ["Pre-existing conditions for the first 24 months", "Infertility treatment", "Self-inflicted injury"],
        ["family", "maternity", "cashless", "comprehensive"],
    ),  # fmt: skip
    _plan(
        "HEALTH",
        "Senior Shield",
        "Health cover designed for ages 60 and above",
        "Gentle on seniors: no upper entry-age cap, home treatment and critical-illness add-on included.",
        300_000,
        3_000_000,
        280,
        [
            "Entry allowed at any age",
            "Home treatment cover",
            "Critical-illness add-on",
            "Cashless treatment",
            "Annual health check-up",
        ],
        ["Pre-existing conditions for the first 12 months", "Cosmetic surgery"],
        ["senior-friendly", "critical-illness", "cashless"],
    ),  # fmt: skip
    _plan(
        "HEALTH",
        "Critical Care Max",
        "Large lump-sum protection for serious illness",
        "Pays on diagnosis of listed critical illnesses on top of normal hospital cover, for high coverage needs.",
        1_000_000,
        10_000_000,
        255,
        [
            "Lump-sum payout on diagnosis of 30+ critical illnesses",
            "Second medical opinion",
            "Hospitalisation cover",
            "Air ambulance",
        ],
        ["Illness diagnosed within 90 days of the start date", "Self-inflicted injury"],
        ["critical-illness", "premium", "comprehensive"],
    ),  # fmt: skip
    _plan(
        "HEALTH",
        "Health Lifetime Secure",
        "Cover that keeps renewing for life",
        "A premium family plan with guaranteed lifelong renewal and maternity benefits from year two.",
        1_000_000,
        10_000_000,
        230,
        [
            "Guaranteed lifelong renewal",
            "Maternity cover after a 24-month wait",
            "Cashless treatment",
            "Domiciliary hospitalisation",
            "Global emergency cover",
        ],
        ["Pre-existing conditions for the first 24 months", "Experimental treatments"],
        ["long-term", "family", "premium", "maternity"],
    ),  # fmt: skip
    # ---- HOME (coverage 10,00,000 .. 5,00,00,000) --------------------------------------------------------------
    _plan(
        "HOME",
        "Home Essentials",
        "Basic protection for the structure of your home",
        "Covers the building against fire, storm and burglary at an entry-level price.",
        1_000_000,
        10_000_000,
        28,
        ["Fire, lightning and explosion", "Storm and cyclone damage", "Burglary and theft of fixtures"],
        ["Gradual deterioration and damp", "War and nuclear risks", "Unoccupied for more than 60 days"],
        ["budget", "theft-protection"],
    ),  # fmt: skip
    _plan(
        "HOME",
        "Home Flood Guard",
        "Extra protection if you live in a flood-prone area",
        "Building and contents cover with flood and water-damage protection, ideal for low-lying locations.",
        2_000_000,
        30_000_000,
        45,
        [
            "Flood and water-damage cover",
            "Burglary and theft of contents",
            "Storm and cyclone damage",
            "Temporary accommodation costs",
        ],
        ["Gradual deterioration and damp", "Damage from poor maintenance"],
        ["flood-cover", "comprehensive", "theft-protection"],
    ),  # fmt: skip
    _plan(
        "HOME",
        "Home Premium Elite",
        "Top-tier cover for valuable homes and contents",
        "Replacement value for contents, jewellery and electronics, plus flood cover and alternate stay.",
        5_000_000,
        50_000_000,
        68,
        [
            "Replacement value with no depreciation on contents",
            "Flood and water-damage cover",
            "Jewellery and valuables up to a set limit",
            "Alternate accommodation for up to 6 months",
            "Public liability cover",
        ],
        ["War and nuclear risks", "Intentional damage by the policyholder"],
        ["premium", "comprehensive", "flood-cover", "zero-depreciation"],
    ),  # fmt: skip
    _plan(
        "HOME",
        "Family Home Secure",
        "Long-term cover for the family house",
        "A balanced plan for a family-owned home with multi-year pricing stability and flood protection.",
        2_500_000,
        25_000_000,
        52,
        [
            "Fire, storm and flood cover",
            "Accidental damage to the building",
            "Personal accident cover for family",
            "Rate lock for 3 years",
        ],
        ["Gradual deterioration and damp", "Unoccupied for more than 60 days"],
        ["family", "flood-cover", "long-term"],
    ),  # fmt: skip
    _plan(
        "HOME",
        "Tenant Contents Cover",
        "Protect your belongings if you rent",
        "Covers the contents you own inside a rented home against theft and fire, without insuring the building.",
        1_000_000,
        5_000_000,
        32,
        ["Theft and burglary of contents", "Fire and explosion damage to contents", "Portable electronics cover"],
        ["The building structure", "Business equipment"],
        ["budget", "theft-protection"],
    ),  # fmt: skip
]


def seed(repo: Repository, now: datetime | None = None) -> tuple[int, int]:
    """Insert the dummy plans. Returns (added, skipped)."""
    repo.bootstrap()
    stamp = now or utc_now()
    added = skipped = 0
    with repo.transaction() as tx:
        for i, data in enumerate(SEED_PLANS):
            if tx.plan_name_taken(data["product_type"], data["name"]):
                skipped += 1
                continue
            at = stamp + timedelta(milliseconds=i)  # distinct, ordered created_at values
            tx.insert_plan({**data, "id": str(uuid.uuid4()), "status": "ACTIVE", "created_at": at, "updated_at": at})
            added += 1
    return added, skipped


def main() -> None:
    from app.config import Settings
    from app.repo.postgres import PostgresRepository

    url = os.environ.get("POLICY_DATABASE_URL") or Settings(internal_api_key="cli").policy_database_url
    repo = PostgresRepository.from_url(url)
    try:
        added, skipped = seed(repo)
    finally:
        repo.close()
    print(f"plan catalog: {added} added, {skipped} already present")


if __name__ == "__main__":
    main()
