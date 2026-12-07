import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Quote } from "../src/api/types.ts";
import { activePolicy, AUTO_INPUT, buyPolicy, createQuote, DECLINED_INPUT, HEALTH_INPUT, submitClaim } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const statCard = (label: string) => {
  const dt = screen.getByText(label, { selector: "dt" });
  return within(dt.parentElement as HTMLElement);
};

describe("client dashboard", () => {
  it("FE-004: shows the client's policy, open-invoice and claim counts and recent notifications", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice"); // 1 active policy, paid invoice, POLICY_ACTIVATED notification
    await buyPolicy(gw, "alice", HEALTH_INPUT); // 2nd policy, open invoice of Rs 20,250
    await submitClaim(gw, "alice", policy); // 1 claim in progress + CLAIM_SUBMITTED notification
    await activePolicy(gw, "bob"); // someone else's data must never show up
    renderApp({ gateway: gw, as: "alice", route: "/client" });

    expect(await screen.findByRole("heading", { name: "Welcome, Alice" })).toBeInTheDocument();
    await waitFor(() => expect(statCard("Policies").getByText("2")).toBeInTheDocument());
    expect(statCard("Policies").getByText("1 active")).toBeInTheDocument();
    expect(statCard("Open invoices").getByText("1")).toBeInTheDocument();
    expect(statCard("Open invoices").getByText("₹20,250 due")).toBeInTheDocument();
    expect(statCard("Claims").getByText("1")).toBeInTheDocument();
    expect(statCard("Claims").getByText("1 in progress")).toBeInTheDocument();
    expect(statCard("Unread notifications").getByText("2")).toBeInTheDocument();
    expect(await screen.findByText("Policy active")).toBeInTheDocument();
    expect(screen.getByText("Claim received")).toBeInTheDocument();
    // header badge mirrors the unread count
    expect(await screen.findByTestId("unread-badge")).toHaveTextContent("2");
  });

  it("FE-004: an empty account shows friendly empty states, not errors", async () => {
    renderApp({ as: "bob", route: "/client" });
    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
    expect(screen.getByText("Nothing to pay")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("FE-004: a failing API shows the error message with a retry", async () => {
    const gw = createFakeGateway();
    gw.fail("GET", /^\/notifications/, 502, "UPSTREAM_UNAVAILABLE", "The notification service is unavailable.", 4);
    renderApp({ gateway: gw, as: "alice", route: "/client" });
    expect(await screen.findAllByText("The notification service is unavailable.")).not.toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Try again" }).length).toBeGreaterThan(0);
  });
});

describe("quote calculator", () => {
  const fillCommon = async (ui: ReturnType<typeof renderApp>, age: string, coverage: string, deductible = "0") => {
    await ui.user.type(screen.getByLabelText("Your age"), age);
    await ui.user.type(screen.getByLabelText("Coverage amount (₹)"), coverage);
    await ui.user.clear(screen.getByLabelText("Deductible (₹)"));
    await ui.user.type(screen.getByLabelText("Deductible (₹)"), deductible);
  };

  it("FE-005: the product selector switches the risk-attribute fields", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    expect(await screen.findByLabelText("Vehicle age (years)")).toBeInTheDocument();
    expect(screen.getByLabelText("Annual mileage (km)")).toBeInTheDocument();

    await ui.user.click(screen.getByRole("radio", { name: /Health insurance/ }));
    expect(screen.getByLabelText("Do you smoke?")).toBeInTheDocument();
    expect(screen.getByLabelText("Body mass index (BMI)")).toBeInTheDocument();
    expect(screen.queryByLabelText("Vehicle age (years)")).not.toBeInTheDocument();

    await ui.user.click(screen.getByRole("radio", { name: /Home insurance/ }));
    expect(screen.getByLabelText("Property age (years)")).toBeInTheDocument();
    expect(screen.getByLabelText("Is the property in a flood zone?")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Home insurance/ })).toHaveAttribute("aria-checked", "true");
    // the coverage hint follows the product's range (04 section 1.1)
    expect(screen.getByText("₹10,00,000 to ₹5,00,00,000")).toBeInTheDocument();
  });

  it("FE-005: applies the 04 section 1.1 rules client-side and sends nothing until they pass", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));
    expect(await screen.findByText("Enter a whole number between 18 and 99.")).toBeInTheDocument();
    expect(screen.getByText("Enter a whole-rupee amount between ₹1,00,000 and ₹50,00,000.")).toBeInTheDocument();
    expect(screen.getAllByText("Enter a whole number between 0 and 30.")).toHaveLength(1);
    expect(screen.getByText("Enter a whole number between 0 and 100000.")).toBeInTheDocument();

    await fillCommon(ui, "17", "500000", "150000");
    await ui.user.type(screen.getByLabelText("Vehicle age (years)"), "5");
    await ui.user.type(screen.getByLabelText("Annual mileage (km)"), "12000");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));
    expect(await screen.findByText("Enter a whole number between 18 and 99.")).toBeInTheDocument();
    expect(screen.getByText("Deductible can be at most 20% of coverage (₹1,00,000).")).toBeInTheDocument();
    expect(ui.gw.log.some((l) => l.method === "POST")).toBe(false);
    expect(ui.gw.state.quotes).toHaveLength(0);
  });

  it("FE-005: HEALTH needs an explicit smoker choice and a BMI inside 10.0 to 60.0", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new?product=HEALTH" });
    await screen.findByLabelText("Do you smoke?");
    await fillCommon(ui, "40", "1000000", "50000");
    await ui.user.type(screen.getByLabelText("Body mass index (BMI)"), "61");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));
    expect(await screen.findByText("Choose yes or no.")).toBeInTheDocument();
    expect(screen.getByText("Enter a number between 10.0 and 60.0.")).toBeInTheDocument();
    expect(ui.gw.state.quotes).toHaveLength(0);
  });

  it("FE-005: a valid form creates the quote through the gateway and opens it", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    await fillCommon(ui, "30", "5,00,000", "10000");
    await ui.user.type(screen.getByLabelText("Vehicle age (years)"), "5");
    await ui.user.type(screen.getByLabelText("Annual mileage (km)"), "12000");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));

    await waitFor(() => expect(ui.location()).toMatch(/^\/client\/quotes\/[0-9a-f-]{36}$/));
    expect(await screen.findByTestId("premium")).toHaveTextContent("₹6,000"); // vector 1 of 04 section 1.5
    const [stored] = ui.gw.state.quotes;
    expect(stored).toMatchObject({ ...AUTO_INPUT, owner_user_id: ui.gw.user("alice").id });
    expect(ui.gw.log.filter((l) => l.method === "POST").map((l) => l.path)).toEqual(["/quotes"]); // only Policy via the gateway
  });

  it("FE-005: per-field details from a server 422 are shown next to the fields", async () => {
    const gw = createFakeGateway();
    gw.fail("POST", /^\/quotes$/, 422, "VALIDATION_ERROR", "Request validation failed.", 1, [
      { field: "risk_attributes.bmi", issue: "must be a number between 10.0 and 60.0" },
      { field: "body.coverage_amount_inr", issue: "outside the allowed range" },
    ]);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/quotes/new?product=HEALTH" });
    await screen.findByLabelText("Do you smoke?");
    await fillCommon(ui, "40", "1000000", "50000");
    await ui.user.selectOptions(screen.getByLabelText("Do you smoke?"), "true");
    await ui.user.type(screen.getByLabelText("Body mass index (BMI)"), "31");
    await ui.user.click(screen.getByRole("button", { name: "Calculate premium" }));

    const bmiField = await screen.findByLabelText("Body mass index (BMI)");
    await waitFor(() => expect(bmiField).toHaveAccessibleDescription("must be a number between 10.0 and 60.0"));
    expect(screen.getByLabelText("Coverage amount (₹)")).toHaveAccessibleDescription("outside the allowed range");
    expect(screen.getByRole("alert")).toHaveTextContent("Request validation failed.");
    expect(ui.location()).toBe("/client/quotes/new?product=HEALTH"); // stayed on the form
  });

  it("FE-005: lists the client's recent quotes", async () => {
    const gw = createFakeGateway();
    await createQuote(gw, "alice", HEALTH_INPUT);
    await createQuote(gw, "bob", AUTO_INPUT);
    renderApp({ gateway: gw, as: "alice", route: "/client/quotes/new" });
    const recent = (await screen.findByText("Recent quotes")).closest("section") as HTMLElement;
    expect(await within(recent).findByRole("link", { name: "Health insurance" })).toBeInTheDocument();
    expect(within(recent).queryByRole("link", { name: "Auto insurance" })).not.toBeInTheDocument();
  });
});

describe("quote result", () => {
  it("FE-006: shows the risk score, tier, INR premium and an expiry countdown", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice", HEALTH_INPUT);
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByRole("heading", { name: "Health insurance quote" })).toBeInTheDocument();
    expect(screen.getByTestId("premium")).toHaveTextContent("₹20,250"); // vector 2
    expect(screen.getByText("Medium · 56/100")).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "Risk score" })).toHaveAttribute("aria-valuenow", "56");
    expect(screen.getByTestId("countdown").textContent).toMatch(/^23h 59m \d{2}s$/);
    expect(screen.getByRole("button", { name: "Buy this policy" })).toBeEnabled();
  });

  it("FE-006: buying creates a pending policy and opens it", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    await ui.user.click(await screen.findByRole("button", { name: "Buy this policy" }));
    await waitFor(() => expect(ui.location()).toMatch(/^\/client\/policies\//));
    const [policy] = gw.state.policies;
    expect(await screen.findByRole("heading", { name: policy.policy_number })).toBeInTheDocument();
    expect(policy.status).toBe("PENDING_PAYMENT");
    expect(gw.state.quotes[0].status).toBe("CONVERTED");
  });

  it("FE-006: a DECLINED quote shows a decline notice and no premium, and cannot be bought", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice", DECLINED_INPUT);
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByText(/unable to offer cover/)).toBeInTheDocument();
    expect(screen.queryByTestId("premium")).not.toBeInTheDocument();
    expect(screen.getByText("Very high · 100/100")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Buy this policy" })).toBeDisabled();
  });

  it("FE-006: an EXPIRED quote cannot be bought", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice");
    gw.state.quotes[0].expires_at = new Date(gw.now() - 1000).toISOString();
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByText(/This quote has expired/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Buy this policy" })).toBeDisabled();
    expect(screen.queryByTestId("countdown")).not.toBeInTheDocument();
  });

  it("FE-006: the button locks itself when the countdown reaches zero", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice");
    gw.state.quotes[0].expires_at = new Date(gw.now() + 1500).toISOString();
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByRole("button", { name: "Buy this policy" })).toBeEnabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Buy this policy" })).toBeDisabled(), { timeout: 5000 });
    expect(screen.getByText(/This quote has expired/)).toBeInTheDocument();
  });

  it("FE-006: a CONVERTED quote cannot be bought again and points to the policies", async () => {
    const gw = createFakeGateway();
    const { quote } = await buyPolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByText(/already bought a policy/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Buy this policy" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "View your policies" })).toHaveAttribute("href", "/client/policies");
  });

  it("FE-006: server rejections when buying are shown (QUOTE_ALREADY_USED)", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice");
    gw.fail("POST", /^\/policies$/, 409, "QUOTE_ALREADY_USED", "This quote has already been used to buy a policy.");
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    await ui.user.click(await screen.findByRole("button", { name: "Buy this policy" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This quote has already been used to buy a policy.");
    expect(ui.location()).toBe(`/client/quotes/${quote.id}`);
  });

  it("FE-006: another client's quote is a not-found, never its contents", async () => {
    const gw = createFakeGateway();
    const quote: Quote = await createQuote(gw, "bob");
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByRole("alert")).toHaveTextContent("Quote not found.");
    expect(screen.queryByTestId("premium")).not.toBeInTheDocument();
  });
});
