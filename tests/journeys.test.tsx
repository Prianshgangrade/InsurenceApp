import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { API_BASE_URL } from "../src/api/client.ts";
import { createFakeGateway, USERS } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";
import { todayIso } from "./support/data.ts";

// The two end-to-end journeys of the product, driven through the real UI against the fake gateway (the six
// backend services are not involved). They mirror harness/verify_local.py's journey.client / journey.admin.
function gatewayWithUrlLog() {
  const gw = createFakeGateway();
  const urls: string[] = [];
  const original = gw.fetch;
  gw.fetch = (input, init) => {
    urls.push(String(input));
    return original(input, init);
  };
  return { gw, urls };
}

async function login(ui: ReturnType<typeof renderApp>, who: "alice" | "admin") {
  await ui.user.type(screen.getByLabelText("Email"), USERS[who].email);
  await ui.user.type(screen.getByLabelText("Password"), USERS[who].password);
  await ui.user.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("end-to-end journeys", () => {
  it("JOURNEY-CLIENT: login -> quote -> buy -> pay -> active -> file a claim -> notifications", async () => {
    const { gw, urls } = gatewayWithUrlLog();
    const ui = renderApp({ gateway: gw, route: "/" });

    // anonymous visitors land on the public landing page, then go to sign in
    expect(await screen.findByRole("heading", { level: 1, name: "Insurance that keeps its promises." })).toBeInTheDocument();
    await ui.user.click(within(screen.getByRole("banner")).getByRole("link", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    await login(ui, "alice");
    expect(await screen.findByRole("heading", { name: "Welcome, Alice" })).toBeInTheDocument();

    // quote (vector 1 of 04 section 1.5: Rs 6,000, LOW 33)
    await ui.user.click(screen.getAllByRole("link", { name: "Get a quote" })[0]);
    await ui.user.type(await screen.findByLabelText("Your age"), "30");
    await ui.user.type(screen.getByLabelText("Coverage amount (₹)"), "500000");
    await ui.user.clear(screen.getByLabelText("Deductible (₹)"));
    await ui.user.type(screen.getByLabelText("Deductible (₹)"), "10000");
    await ui.user.type(screen.getByLabelText("Vehicle age (years)"), "5");
    await ui.user.type(screen.getByLabelText("Annual mileage (km)"), "12000");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));
    expect(await screen.findByTestId("premium")).toHaveTextContent("₹6,000");
    expect(screen.getByText("Low · 33/100")).toBeInTheDocument();

    // buy -> pending policy
    await ui.user.click(screen.getByRole("button", { name: "Buy this policy" }));
    const policy = await waitFor(() => {
      expect(gw.state.policies).toHaveLength(1);
      return gw.state.policies[0];
    });
    expect(await screen.findByRole("heading", { name: policy.policy_number })).toBeInTheDocument();
    expect(screen.getAllByText("Pending payment").length).toBeGreaterThan(0);

    // pay the invoice
    await ui.user.click(await screen.findByRole("link", { name: "Pay now" }));
    await ui.user.click(await screen.findByRole("button", { name: /^Pay INV-/ }));
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));
    expect(await screen.findByText(/Payment successful/)).toBeInTheDocument();

    // policy is ACTIVE (refetched, not stale)
    await ui.user.click(screen.getByRole("link", { name: "Policies" }));
    const row = within((await screen.findByRole("link", { name: policy.policy_number })).closest("tr") as HTMLElement);
    await waitFor(() => expect(row.getByText("Active")).toBeInTheDocument());
    expect(row.getByText("Paid")).toBeInTheDocument();

    // file a claim against it
    await ui.user.click(screen.getByRole("link", { name: "Claims" }));
    await ui.user.click((await screen.findAllByRole("link", { name: "File a claim" }))[0]);
    await ui.user.selectOptions(await screen.findByLabelText("Policy"), policy.id);
    await ui.user.selectOptions(screen.getByLabelText("Claim type"), "ACCIDENT");
    fireEvent.change(screen.getByLabelText("Incident date"), { target: { value: todayIso(gw) } });
    await ui.user.type(screen.getByLabelText("What happened?"), "Hit by another car while parked outside.");
    await ui.user.type(screen.getByLabelText("Amount claimed (₹)"), "100000");
    await ui.user.click(screen.getByRole("button", { name: "Submit claim" }));
    const claim = await waitFor(() => {
      expect(gw.state.claims).toHaveLength(1);
      return gw.state.claims[0];
    });
    expect(await screen.findByRole("heading", { name: claim.claim_number })).toBeInTheDocument();
    expect(screen.getAllByText("Submitted").length).toBeGreaterThan(0);

    // notifications: policy activated + claim received, unread badge in the header
    await ui.user.click(screen.getByRole("link", { name: /^Notifications/ }));
    expect(await screen.findByText("Policy active")).toBeInTheDocument();
    expect(screen.getByText("Claim received")).toBeInTheDocument();
    expect(screen.getByTestId("unread-badge")).toHaveTextContent("2");

    // the SPA only ever talked to the gateway, and never to an /internal route
    expect(urls.length).toBeGreaterThan(20);
    expect(urls.every((u) => u.startsWith(`${API_BASE_URL}/`))).toBe(true);
    expect(urls.some((u) => u.includes("/internal"))).toBe(false);
    expect(gw.log.every((l) => l.status < 500)).toBe(true);
  });

  it("JOURNEY-ADMIN: login -> inspect risk -> review -> approve -> disburse -> claim PAID -> ledger -> audit", async () => {
    const { gw, urls } = gatewayWithUrlLog();
    // a client has an active policy and a filed claim (set up through the same gateway rules)
    const { activePolicy, submitClaim } = await import("./support/data.ts");
    const { policy } = await activePolicy(gw, "alice");
    const claim = await submitClaim(gw, "alice", policy, { claimed_amount_inr: 100_000 });

    const ui = renderApp({ gateway: gw, route: "/login" });
    await login(ui, "admin");
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(await screen.findByTestId("svc-gateway")).toBeInTheDocument();

    // triage queue: the claim with its underwriting risk score
    await ui.user.click(screen.getByRole("link", { name: "Claims" }));
    const queueRow = within((await screen.findByRole("link", { name: claim.claim_number })).closest("tr") as HTMLElement);
    expect(await queueRow.findByText("Low · 33/100")).toBeInTheDocument();

    // underwriting: the assessment behind that score
    await ui.user.click(screen.getByRole("link", { name: "Underwriting" }));
    await ui.user.click(await screen.findByRole("button", { name: "Show breakdown" }));
    expect(screen.getByRole("table", { name: "Score factors" })).toBeInTheDocument();

    // review -> approve (capped at max payable ₹90,000) from the claim detail
    await ui.user.click(screen.getByRole("link", { name: "Claims" }));
    await ui.user.click(await screen.findByRole("link", { name: claim.claim_number }));
    const decision = () => within(screen.getByRole("heading", { name: "Decision" }).closest("section") as HTMLElement);
    await ui.user.click(await decision().findByRole("button", { name: "Review" }));
    await ui.user.click(await decision().findByRole("button", { name: "Approve" }));
    expect(screen.getByLabelText("Approved amount (₹)")).toHaveValue("90000");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));

    // disburse the payout -> claim PAID
    await ui.user.click(await decision().findByRole("button", { name: "Disburse payout" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm payout" }));
    await waitFor(() => expect(gw.state.claims[0].status).toBe("PAID"));
    expect(await decision().findByText(/No actions available/)).toBeInTheDocument();

    // ledger: two balanced postings for the payout
    await ui.user.click(screen.getByRole("link", { name: "Billing" }));
    await ui.user.click(await screen.findByRole("tab", { name: "Ledger" }));
    await ui.user.selectOptions(await screen.findByLabelText("Reference"), "PAYOUT");
    await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));
    expect(screen.getByText("Claims expense", { selector: "td" })).toBeInTheDocument();
    expect(screen.getAllByText("₹90,000")).toHaveLength(2);

    // audit trail shows the whole story
    await ui.user.click(screen.getByRole("link", { name: "Audit trail" }));
    expect(await screen.findByText("PAYOUT_DISBURSED")).toBeInTheDocument();
    for (const t of ["CLAIM_UNDER_REVIEW", "CLAIM_APPROVED", "CLAIM_PAID", "AUTH_LOGIN_SUCCEEDED"]) expect(screen.getByText(t)).toBeInTheDocument();

    expect(urls.every((u) => u.startsWith(`${API_BASE_URL}/`))).toBe(true);
    expect(urls.some((u) => u.includes("/internal"))).toBe(false);
    expect(gw.log.every((l) => l.status < 500)).toBe(true);
  });
});
