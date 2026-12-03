import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  activePolicy,
  approvedClaim,
  AUTO_INPUT,
  buyPolicy,
  createQuote,
  DECLINED_INPUT,
  HEALTH_INPUT,
  HOME_INPUT,
  seedPolicies,
  submitClaim,
  todayIso,
} from "./support/data.ts";
import { createFakeGateway, type FakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const rowOf = (target: string | RegExp | HTMLElement) =>
  within((target instanceof HTMLElement ? target : screen.getByText(target)).closest("tr") as HTMLElement);
const statCard = (label: string) => within(screen.getByText(label, { selector: "dt" }).parentElement as HTMLElement);

/** alice: active AUTO (6,000) + pending HOME (13,125) + a claim paid out (90,000). bob: active HEALTH (20,250). */
async function portfolio() {
  const gw = createFakeGateway();
  const alice = await activePolicy(gw, "alice");
  const home = await buyPolicy(gw, "alice", HOME_INPUT);
  const bob = await activePolicy(gw, "bob", HEALTH_INPUT);
  const claim = await approvedClaim(gw, "alice", alice.policy, 90_000);
  await gw.as("admin").post(`/billing/payouts/${claim.payout_id}/disburse`);
  await submitClaim(gw, "bob", bob.policy);
  return { gw, alice, bob, home, claim };
}

describe("admin dashboard", () => {
  it("FE-013: shows policy stats, claim stats and the billing summary in rupees", async () => {
    const { gw } = await portfolio();
    renderApp({ gateway: gw, as: "admin", route: "/admin" });
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();

    await waitFor(() => expect(statCard("Total policies").getByText("3")).toBeInTheDocument());
    expect(statCard("Active premium / yr").getByText("₹26,250")).toBeInTheDocument(); // 6,000 + 20,250
    expect(screen.getByText("Active: 2")).toBeInTheDocument();
    expect(screen.getByText("Pending payment: 1")).toBeInTheDocument();
    // by product is now a bar per product (value at the end of each bar); see admin-charts.test.tsx (FE-033)
    const product = within((await screen.findByRole("heading", { name: "Policies by product" })).closest("section") as HTMLElement);
    for (const name of ["Auto", "Health", "Home"]) expect(product.getByText(name).closest("li")).toHaveTextContent(`${name}1`);

    await waitFor(() => expect(statCard("Total claims").getByText("2")).toBeInTheDocument());
    expect(statCard("Paid out").getByText("₹90,000")).toBeInTheDocument();
    expect(statCard("Paid out").getByText("₹90,000 approved")).toBeInTheDocument();
    expect(statCard("Claimed").getByText("₹2,00,000")).toBeInTheDocument();
    expect(screen.getByText("Submitted: 1")).toBeInTheDocument();
    expect(screen.getByText("Paid: 1")).toBeInTheDocument();

    expect(await statCard("Premiums collected").findByText("₹26,250")).toBeInTheDocument();
    expect(statCard("Claims paid").getByText("₹90,000")).toBeInTheDocument();
    expect(statCard("Open invoices").getByText("₹13,125")).toBeInTheDocument();
    expect(statCard("Pending payouts").getByText("₹0")).toBeInTheDocument();
    expect(statCard("Net position").getByText("-₹63,750")).toBeInTheDocument(); // collected - paid, may be negative
  });

  it("FE-013: shows each service's health with port and latency, and flags a degraded system", async () => {
    const gw = createFakeGateway();
    gw.state.health.billing = "DOWN";
    renderApp({ gateway: gw, as: "admin", route: "/admin" });
    const names = ["gateway", "policy", "claims", "underwriting", "billing", "notify"];
    for (const name of names) expect(await screen.findByTestId(`svc-${name}`)).toBeInTheDocument();
    expect(within(screen.getByTestId("svc-billing")).getByText("Down")).toBeInTheDocument();
    expect(within(screen.getByTestId("svc-billing")).getByText(/:8004 · \d+ ms/)).toBeInTheDocument();
    expect(within(screen.getByTestId("svc-policy")).getByText("Up")).toBeInTheDocument();
    expect(within(screen.getByTestId("svc-notify")).getByText(/:8005/)).toBeInTheDocument();
    expect(screen.getByText("Degraded")).toBeInTheDocument();
  });

  it("FE-013: one failing section does not take the dashboard down", async () => {
    const { gw } = await portfolio();
    gw.fail("GET", /^\/billing\/summary/, 502, "UPSTREAM_UNAVAILABLE", "The billing service is unavailable.", 3);
    renderApp({ gateway: gw, as: "admin", route: "/admin" });
    expect(await screen.findAllByText("The billing service is unavailable.")).not.toHaveLength(0);
    await waitFor(() => expect(statCard("Total policies").getByText("3")).toBeInTheDocument());
    expect(await screen.findByTestId("svc-gateway")).toBeInTheDocument();
  });
});

describe("admin policies and plans", () => {
  it("FE-014: lists every owner's policies with risk and period, and filters by status, product and owner", async () => {
    const { gw, alice, bob, home } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/policies" });
    const table = async () => within((await screen.findByRole("heading", { name: "All policies" })).closest("section") as HTMLElement);
    expect(await table().then((t) => t.findByText(alice.policy.policy_number))).toBeInTheDocument();
    const t = await table();
    expect(t.getByText(bob.policy.policy_number)).toBeInTheDocument();
    expect(t.getByText(home.policy.policy_number)).toBeInTheDocument();
    expect(rowOf(alice.policy.policy_number).getByText("Low · 33/100")).toBeInTheDocument();
    expect(rowOf(bob.policy.policy_number).getByText("Medium · 56/100")).toBeInTheDocument();
    expect(rowOf(bob.policy.policy_number).getByText("₹20,250")).toBeInTheDocument();

    await ui.user.selectOptions(t.getByLabelText("Status"), "PENDING_PAYMENT");
    await waitFor(() => expect(screen.queryByText(alice.policy.policy_number)).not.toBeInTheDocument());
    expect(screen.getByText(home.policy.policy_number)).toBeInTheDocument();

    await ui.user.selectOptions(t.getByLabelText("Status"), "");
    await ui.user.selectOptions(t.getByLabelText("Product"), "HEALTH");
    await waitFor(() => expect(screen.queryByText(alice.policy.policy_number)).not.toBeInTheDocument());
    expect(screen.getByText(bob.policy.policy_number)).toBeInTheDocument();

    await ui.user.selectOptions(t.getByLabelText("Product"), "");
    await ui.user.type(t.getByLabelText("Owner (user id)"), gw.user("alice").id);
    await waitFor(() => expect(screen.queryByText(bob.policy.policy_number)).not.toBeInTheDocument());
    expect(screen.getByText(alice.policy.policy_number)).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes(`owner_user_id=${gw.user("alice").id}`))).toBe(true);
  });

  it("FE-014: an owner filter that is not a UUID is flagged and never sent", async () => {
    const { gw } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/policies" });
    await ui.user.type(await screen.findByLabelText("Owner (user id)"), "alice");
    expect(await screen.findByText("Enter a full user id (UUID).")).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("owner_user_id=alice"))).toBe(false);
  });

  it("FE-014: clicking an owner id filters to that owner", async () => {
    const { gw, bob, alice } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/policies" });
    const bobRow = rowOf(await screen.findByText(bob.policy.policy_number));
    await ui.user.click(bobRow.getByRole("button", { name: gw.user("bob").id.slice(0, 8) }));
    await waitFor(() => expect(screen.queryByText(alice.policy.policy_number)).not.toBeInTheDocument());
    expect(screen.getByLabelText("Owner (user id)")).toHaveValue(gw.user("bob").id);
  });

  it("FE-014: paginates the policy list", async () => {
    const { gw, alice } = await portfolio();
    seedPolicies(gw, "bob", 25, alice.policy);
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/policies" });
    expect(await screen.findByText(/Page 1 of 2 · 28 results/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText(/Page 2 of 2/)).toBeInTheDocument();
  });

  it("FE-014: the plans panel documents each product, with live counts, and is honest that editing is unsupported", async () => {
    const { gw } = await portfolio();
    renderApp({ gateway: gw, as: "admin", route: "/admin/policies" });
    const plans = within((await screen.findByRole("heading", { name: "Insurance plans" })).closest("section") as HTMLElement);
    const auto = plans.getByText("Auto insurance").closest("tr") as HTMLElement;
    expect(within(auto).getByText("₹1,00,000 – ₹50,00,000")).toBeInTheDocument();
    expect(within(auto).getByText("1.20% of cover / yr")).toBeInTheDocument();
    expect(within(plans.getByText("Health insurance").closest("tr") as HTMLElement).getByText("1.80% of cover / yr")).toBeInTheDocument();
    expect(within(plans.getByText("Home insurance").closest("tr") as HTMLElement).getByText("0.35% of cover / yr")).toBeInTheDocument();
    await waitFor(() => expect(within(auto).getByText("1")).toBeInTheDocument()); // policies per product from /policies/stats
    expect(plans.getByText(/Manage the plans clients can choose from under Plans/)).toBeInTheDocument();
    expect(plans.queryByRole("button")).not.toBeInTheDocument(); // no create/update controls without a backing API
  });
});

describe("admin billing", () => {
  it("FE-017: invoices tab lists all invoices and filters by status", async () => {
    const { gw, alice, home } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    const aliceInv = gw.state.invoices.find((i) => i.policy_id === alice.policy.id)!;
    const homeInv = gw.state.invoices.find((i) => i.policy_id === home.policy.id)!;
    expect(await screen.findByText(aliceInv.invoice_number)).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(4); // header + 3 invoices (all owners)
    expect(rowOf(homeInv.invoice_number).getByText("Open")).toBeInTheDocument();
    await ui.user.selectOptions(screen.getByLabelText("Status"), "OPEN");
    await waitFor(() => expect(screen.queryByText(aliceInv.invoice_number)).not.toBeInTheDocument());
    expect(screen.getByText(homeInv.invoice_number)).toBeInTheDocument();
  });

  it("FE-017: payouts tab disburses a pending payout after a confirmation", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await approvedClaim(gw, "alice", policy, 90_000);
    const payout = gw.state.payouts[0];
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Payouts" }));
    const row = rowOf(await screen.findByText(payout.payout_number));
    expect(row.getByText("Pending")).toBeInTheDocument();
    expect(row.getByText(claim.claim_number)).toBeInTheDocument();
    await ui.user.click(row.getByRole("button", { name: `Disburse ${payout.payout_number}` }));
    expect(gw.state.payouts[0].status).toBe("PENDING"); // not yet: needs confirming
    await ui.user.click(screen.getByRole("button", { name: "Confirm ₹90,000" }));
    await waitFor(() => expect(rowOf(payout.payout_number).getByText("Paid")).toBeInTheDocument());
    expect(gw.state.payouts[0]).toMatchObject({ status: "PAID", claim_synced: true });
    expect(gw.state.claims[0].status).toBe("PAID");
    expect(rowOf(payout.payout_number).queryByRole("button")).not.toBeInTheDocument();
  });

  it("FE-017: a payout whose claim sync failed shows as pending sync and can be retried", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    await approvedClaim(gw, "alice", policy, 90_000);
    const payout = gw.state.payouts[0];
    gw.flags.failClaimSyncOnce = true;
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Payouts" }));
    await ui.user.click(await screen.findByRole("button", { name: `Disburse ${payout.payout_number}` }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm ₹90,000" }));
    expect(await screen.findByText("Paid · claim sync pending")).toBeInTheDocument();
    expect(screen.getByText(/use “Retry sync” to update the claim/)).toBeInTheDocument();
    await ui.user.click(await screen.findByRole("button", { name: `Retry sync for ${payout.payout_number}` }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm ₹90,000" }));
    await waitFor(() => expect(gw.state.claims[0].status).toBe("PAID"));
    expect(gw.state.ledger.filter((e) => e.ref_type === "PAYOUT")).toHaveLength(2);
  });

  it("FE-017: a 409 on disbursing is shown verbatim", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    await approvedClaim(gw, "alice", policy);
    gw.fail("POST", /\/disburse$/, 409, "PAYOUT_ALREADY_DISBURSED", "This payout has already been disbursed.");
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Payouts" }));
    await ui.user.click(await screen.findByRole("button", { name: /^Disburse PAY-/ }));
    await ui.user.click(screen.getByRole("button", { name: /^Confirm ₹/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This payout has already been disbursed.");
  });

  it("FE-017: the ledger tab shows balanced double-entry rows and filters by account and reference", async () => {
    const { gw } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Ledger" }));
    await waitFor(() => expect(screen.getAllByRole("row").length).toBe(7));
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(6); // 2 invoices paid + 1 payout, two rows each
    const sum = (col: number) =>
      rows.reduce((s, r) => s + Number((r.querySelectorAll("td")[col].textContent ?? "").replace(/[^\d]/g, "") || 0), 0);
    expect(sum(2)).toBe(sum(3)); // total debits == total credits
    expect(sum(2)).toBe(6_000 + 20_250 + 90_000);
    expect(rows[0]).toHaveTextContent(/Payout/); // newest first (seq desc)

    await ui.user.selectOptions(screen.getByLabelText("Account"), "PREMIUM_REVENUE");
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));
    await ui.user.selectOptions(screen.getByLabelText("Account"), "");
    await ui.user.selectOptions(screen.getByLabelText("Reference"), "PAYOUT");
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));
    expect(gw.log.some((l) => l.path.includes("ref_type=PAYOUT"))).toBe(true);
  });

  it("FE-017: the summary tab shows the financial position", async () => {
    const { gw } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Summary" }));
    expect(await statCard("Premiums collected").findByText("₹26,250")).toBeInTheDocument();
    expect(statCard("Claims paid").getByText("₹90,000")).toBeInTheDocument();
    expect(statCard("Net position").getByText("-₹63,750")).toBeInTheDocument();
    expect(statCard("Open invoices").getByText("₹13,125")).toBeInTheDocument();
  });

  it("FE-017: tabs for empty books show empty states", async () => {
    const ui = renderApp({ as: "admin", route: "/admin/billing" });
    expect(await screen.findByText("No invoices")).toBeInTheDocument();
    await ui.user.click(screen.getByRole("tab", { name: "Payouts" }));
    expect(await screen.findByText("No payouts")).toBeInTheDocument();
    await ui.user.click(screen.getByRole("tab", { name: "Ledger" }));
    expect(await screen.findByText("No ledger entries yet")).toBeInTheDocument();
  });
});

describe("admin underwriting", () => {
  const seed = async () => {
    const gw = createFakeGateway();
    await createQuote(gw, "alice", AUTO_INPUT);
    await createQuote(gw, "bob", HEALTH_INPUT);
    await createQuote(gw, "alice", DECLINED_INPUT);
    return gw;
  };

  it("FE-018: lists assessments with score, tier, decision and premium", async () => {
    const gw = await seed();
    renderApp({ gateway: gw, as: "admin", route: "/admin/underwriting" });
    expect(await screen.findByText("Low · 33/100")).toBeInTheDocument();
    expect(screen.getByText("Medium · 56/100")).toBeInTheDocument();
    expect(screen.getByText("Very high · 100/100")).toBeInTheDocument();
    expect(rowOf("Low · 33/100").getByText("₹6,000")).toBeInTheDocument();
    expect(rowOf("Medium · 56/100").getByText("₹20,250")).toBeInTheDocument();
    expect(rowOf("Very high · 100/100").getByText("Declined")).toBeInTheDocument();
    expect(rowOf("Very high · 100/100").getByText("—")).toBeInTheDocument(); // no premium when declined
  });

  it("FE-018: expands the score factors (in order) and the premium breakdown", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/underwriting" });
    await ui.user.click(await rowOf(await screen.findByText("Low · 33/100")).findByRole("button", { name: "Show breakdown" }));
    const factors = within(screen.getByRole("table", { name: "Score factors" }));
    const codes = factors.getAllByRole("row").map((r) => r.textContent);
    expect(codes.slice(0, 5)).toEqual(["BASE+20", "AGE+5", "PRIOR_CLAIMS0", "VEHICLE_AGE+3", "ANNUAL_MILEAGE+5"]); // 04 section 1.2 order, 0-point factors included
    expect(codes[5]).toBe("Score (capped at 100)33");
    expect(screen.getByText("120 bps (1.20% of cover)")).toBeInTheDocument();
    expect(screen.getByText("Risk tier multiplier").nextElementSibling).toHaveTextContent("10000 bps (1.00×)"); // LOW tier
    expect(screen.getByText("Deductible factor").nextElementSibling).toHaveTextContent("10000 bps (1.00×)"); // ratio 200 bps
    expect(screen.getAllByText("₹6,000").length).toBeGreaterThan(1);
    await ui.user.click(screen.getByRole("button", { name: "Hide breakdown" }));
    expect(screen.queryByRole("table", { name: "Score factors" })).not.toBeInTheDocument();
  });

  it("FE-018: a declined assessment explains the missing premium", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/underwriting" });
    await ui.user.click(await rowOf(await screen.findByText("Very high · 100/100")).findByRole("button", { name: "Show breakdown" }));
    expect(screen.getByText(/No premium: the risk was declined \(score 100\/100\)/)).toBeInTheDocument();
    const factors = within(screen.getByRole("table", { name: "Score factors" }));
    expect(factors.getAllByRole("row").map((r) => r.textContent)).toEqual(["BASE+20", "AGE+15", "PRIOR_CLAIMS+30", "SMOKER+20", "BMI+15", "Score (capped at 100)100"]);
  });

  it("FE-018: filters by decision, tier and product through the API", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/underwriting" });
    await screen.findByText("Low · 33/100");
    await ui.user.selectOptions(screen.getByLabelText("Decision"), "DECLINED");
    await waitFor(() => expect(screen.queryByText("Low · 33/100")).not.toBeInTheDocument());
    expect(screen.getByText("Very high · 100/100")).toBeInTheDocument();
    await ui.user.selectOptions(screen.getByLabelText("Decision"), "");
    await ui.user.selectOptions(screen.getByLabelText("Risk tier"), "MEDIUM");
    await waitFor(() => expect(screen.queryByText("Low · 33/100")).not.toBeInTheDocument());
    expect(screen.getByText("Medium · 56/100")).toBeInTheDocument();
    await ui.user.selectOptions(screen.getByLabelText("Risk tier"), "");
    await ui.user.selectOptions(screen.getByLabelText("Product"), "AUTO");
    await waitFor(() => expect(screen.queryByText("Medium · 56/100")).not.toBeInTheDocument());
    expect(screen.getByText("Low · 33/100")).toBeInTheDocument();
    expect(["decision=DECLINED", "risk_tier=MEDIUM", "product_type=AUTO"].every((q) => gw.log.some((l) => l.path.includes(q)))).toBe(true);
  });

  it("FE-018: shows an empty state", async () => {
    renderApp({ as: "admin", route: "/admin/underwriting" });
    expect(await screen.findByText("No assessments match")).toBeInTheDocument();
  });
});

describe("admin audit trail", () => {
  const seed = async (): Promise<FakeGateway> => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await submitClaim(gw, "alice", policy);
    await gw.as("admin").post(`/claims/${claim.id}/review`);
    return gw;
  };

  it("FE-019: shows the audit events newest first with type, summary, actor and entity", async () => {
    const gw = await seed();
    renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    expect(await screen.findByText("CLAIM_UNDER_REVIEW")).toBeInTheDocument();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.length).toBe(gw.state.audit.length);
    expect(rows[0]).toHaveTextContent("CLAIM_UNDER_REVIEW");
    expect(rows[0]).toHaveTextContent("Admin"); // actor role
    expect(rows[0]).toHaveTextContent("Claim"); // entity type
    const types = rows.map((r) => r.querySelector("td:nth-child(2)")?.textContent);
    expect(types).toEqual(expect.arrayContaining(["QUOTE_CREATED", "POLICY_CREATED", "PAYMENT_SUCCEEDED", "POLICY_ACTIVATED", "CLAIM_SUBMITTED"]));
    expect(types[types.length - 1]).toBe("QUOTE_CREATED"); // oldest last
  });

  it("FE-019: filters by event type, entity type and actor", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    await screen.findByText("CLAIM_UNDER_REVIEW");
    await ui.user.type(screen.getByLabelText("Event type"), "claim_submitted");
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(2));
    expect(screen.getByLabelText("Event type")).toHaveValue("CLAIM_SUBMITTED"); // upper-cased as typed
    await ui.user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(5));

    await ui.user.selectOptions(screen.getByLabelText("Entity type"), "CLAIM");
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3)); // submitted + under review
    await ui.user.selectOptions(screen.getByLabelText("Entity type"), "");
    await ui.user.type(screen.getByLabelText("Actor (user id)"), gw.user("admin").id);
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(2)); // only the admin's review
    expect(["event_type=CLAIM_SUBMITTED", "entity_type=CLAIM", `actor_user_id=${gw.user("admin").id}`].every((q) => gw.log.some((l) => l.path.includes(q)))).toBe(true);
  });

  it("FE-019: validates id and date filters and never sends invalid ones", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    await screen.findByText("CLAIM_UNDER_REVIEW");
    await ui.user.type(screen.getByLabelText("Entity id"), "not-a-uuid");
    expect(await screen.findByText("Enter a full id (UUID).")).toBeInTheDocument();
    await ui.user.type(screen.getByLabelText("Event type"), "bad type!");
    expect(await screen.findByText(/Use upper-case letters, digits and underscores/)).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("entity_id=not-a-uuid"))).toBe(false);
    await ui.user.click(screen.getByRole("button", { name: "Clear filters" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2030-02-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2030-01-01" } });
    expect(await screen.findByText("The end date is before the start date.")).toBeInTheDocument();
  });

  it("FE-019: the date range is inclusive whole UTC days", async () => {
    const gw = await seed();
    renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    await screen.findByText("CLAIM_UNDER_REVIEW");
    const today = todayIso(gw);
    fireEvent.change(screen.getByLabelText("From"), { target: { value: today } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: today } });
    await waitFor(() => expect(gw.log.some((l) => l.path.includes(encodeURIComponent(`${today}T00:00:00.000Z`)) && l.path.includes(encodeURIComponent(`${today}T23:59:59.999Z`)))).toBe(true));
    await waitFor(() => expect(screen.getAllByRole("row").length).toBe(gw.state.audit.length + 1)); // everything happened today
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2030-01-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2030-12-31" } });
    expect(await screen.findByText("No events match these filters")).toBeInTheDocument();
  });

  it("FE-019: opening an event shows its details, data and request id", async () => {
    const gw = await seed();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    await ui.user.click(await screen.findByRole("button", { name: /Details for CLAIM_UNDER_REVIEW/ }));
    const panel = within((await screen.findByRole("heading", { name: "Event details" })).closest("section") as HTMLElement);
    expect(await panel.findByText("CLAIM_UNDER_REVIEW")).toBeInTheDocument();
    const data = JSON.parse(panel.getByLabelText("Event data").textContent ?? "{}");
    expect(data).toEqual({ from_status: "SUBMITTED", to_status: "UNDER_REVIEW" });
    expect(panel.getByText(gw.user("admin").id, { exact: false })).toBeInTheDocument();
    await ui.user.click(panel.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("heading", { name: "Event details" })).not.toBeInTheDocument();
  });

  it("FE-019: the trail updates live and can be paused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const gw = await seed();
    renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    await screen.findByText("CLAIM_UNDER_REVIEW");
    expect(screen.getByLabelText("Live updates")).toBeChecked();
    const before = screen.getAllByRole("row").length;

    await createQuote(gw, "bob"); // a new event happens elsewhere
    await vi.advanceTimersByTimeAsync(5_500);
    await waitFor(() => expect(screen.getAllByRole("row").length).toBe(before + 1));

    fireEvent.click(screen.getByLabelText("Live updates")); // pause
    await createQuote(gw, "bob");
    const calls = gw.log.length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(gw.log.length).toBe(calls); // no polling while paused
  });

  it("FE-019: paginates and says when nothing matches", async () => {
    const gw = await seed();
    for (let i = 0; i < 25; i++) gw.state.audit.push({ ...gw.state.audit[0], id: crypto.randomUUID(), summary: `Bulk event ${i}` });
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/audit" });
    expect(await screen.findByText(/Page 1 of 2/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText(/Page 2 of 2/)).toBeInTheDocument();
  });
});
