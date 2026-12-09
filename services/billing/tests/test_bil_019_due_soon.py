"""BIL-019: GET /internal/invoices/due-soon (02 §5, call R): OPEN invoices due on or before the date, due_date asc;
paid / void invoices excluded; date required; internal key required."""

from tests.conftest import ALICE_ID, BOB_ID, INTERNAL, assert_error


def test_BIL_019_due_soon_lists_open_invoices_up_to_the_date(env):
    first = env.seed_invoice(owner=ALICE_ID, amount=6_000)
    second = env.seed_invoice(owner=BOB_ID, amount=9_000)
    paid = env.seed_invoice(owner=ALICE_ID, amount=4_000)
    assert env.pay(paid["id"]).status_code == 200
    due = first["due_date"]
    assert second["due_date"] == due  # the stepping clock stays inside one day

    body = env.client.get(f"/internal/invoices/due-soon?due_on_or_before={due}", headers=INTERNAL).json()
    got = {i["invoice_id"]: i for i in body["items"]}
    assert set(got) == {first["id"], second["id"]}
    assert got[first["id"]] == {
        "invoice_id": first["id"],
        "policy_id": first["policy_id"],
        "owner_user_id": ALICE_ID,
        "amount_inr": 6_000,
        "due_date": due,
    }
    before = env.client.get("/internal/invoices/due-soon?due_on_or_before=2000-01-01", headers=INTERNAL).json()
    assert before == {"items": []}


def test_BIL_019_due_soon_validation_and_guard(env):
    assert_error(env.client.get("/internal/invoices/due-soon"), 401, "UNAUTHENTICATED")
    assert_error(env.client.get("/internal/invoices/due-soon", headers=INTERNAL), 422, "VALIDATION_ERROR")
    assert_error(
        env.client.get("/internal/invoices/due-soon?due_on_or_before=tomorrow", headers=INTERNAL),
        422,
        "VALIDATION_ERROR",
    )
