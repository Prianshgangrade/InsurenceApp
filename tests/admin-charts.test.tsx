import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { activePolicy, approvedClaim, buyPolicy, HEALTH_INPUT, HOME_INPUT, submitClaim } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

/** alice: active AUTO + pending HOME + a paid-out claim (90,000). bob: active HEALTH + a submitted claim. */
async function portfolio() {
  const gw = createFakeGateway();
  const alice = await activePolicy(gw, "alice");
  await buyPolicy(gw, "alice", HOME_INPUT);
  const bob = await activePolicy(gw, "bob", HEALTH_INPUT);
  const claim = await approvedClaim(gw, "alice", alice.policy, 90_000);
  await gw.as("admin").post(`/billing/payouts/${claim.payout_id}/disburse`);
  await submitClaim(gw, "bob", bob.policy);
  return gw;
}

const chart = async (title: string) => within((await screen.findByRole("heading", { name: title })).closest("section") as HTMLElement);
const widthOf = (el: HTMLElement) => parseFloat(el.style.width);

describe("admin dashboard charts", () => {
  it("FE-033: policy and claim charts print every number as text, with shares, glyphs and a live readout", async () => {
    const gw = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin" });

    // policies by status: 2 active, 1 awaiting payment; zero statuses are listed but not drawn
    const status = await chart("Policies by status");
    const active = await status.findByRole("button", { name: /Active: 2/ });
    expect(within(active).getByText("67%")).toBeInTheDocument();
    expect(within(active).getByText("✓")).toBeInTheDocument(); // colour is never the only cue
    expect(status.getByRole("button", { name: /Pending payment: 1/ })).toHaveTextContent("33%");
    expect(status.getByRole("button", { name: /Expired: 0/ })).toBeInTheDocument();
    expect(status.getByRole("button", { name: /Cancelled: 0/ })).toBeInTheDocument();
    expect(status.queryByTestId("seg-EXPIRED")).not.toBeInTheDocument();
    expect(status.getByTestId("seg-ACTIVE")).toHaveAttribute("title", "Active: 2 policies (67%)");
    expect(status.getByTestId("chart-readout")).toHaveTextContent("3 policies in total");

    // hover previews a segment, leaving restores the total, a click pins it
    await ui.user.hover(active);
    expect(status.getByTestId("chart-readout")).toHaveTextContent("Active · 2 policies · 67%");
    await ui.user.unhover(active);
    await ui.user.click(active);
    expect(active).toHaveAttribute("aria-pressed", "true");
    await ui.user.unhover(active);
    expect(status.getByTestId("chart-readout")).toHaveTextContent("Active · 2 policies · 67%");
    await ui.user.click(active);
    expect(active).toHaveAttribute("aria-pressed", "false");
    await ui.user.unhover(active);
    expect(status.getByTestId("chart-readout")).toHaveTextContent("3 policies in total");

    // policies by product: one bar each on a shared axis, value printed at the end
    const product = await chart("Policies by product");
    for (const [key, name] of [["AUTO", "Auto"], ["HEALTH", "Health"], ["HOME", "Home"]]) {
      expect(widthOf(product.getByTestId(`bar-${key}`))).toBe(100);
      expect(product.getByText(name)).toBeInTheDocument();
    }

    // claims: ordinal pipeline, 1 submitted + 1 paid out of 2
    const claims = await chart("Claims by status");
    expect(await claims.findByRole("button", { name: /Submitted: 1/ })).toHaveTextContent("50%");
    expect(claims.getByRole("button", { name: /Paid: 1/ })).toHaveTextContent("50%");
    expect(claims.getByRole("button", { name: /Rejected: 0/ })).toHaveTextContent("✕");
    expect(claims.getByTestId("chart-readout")).toHaveTextContent("2 claims in total");
    expect(claims.getByRole("link", { name: "Open queue" })).toHaveAttribute("href", "/admin/claims");
  });

  it("FE-033: money charts share one scale and show rupees", async () => {
    const gw = await portfolio();
    renderApp({ gateway: gw, as: "admin", route: "/admin" });

    const value = await chart("Claim value, rupees");
    expect(await value.findByText("₹2,00,000")).toBeInTheDocument();
    expect(widthOf(value.getByTestId("bar-claimed"))).toBe(100);
    expect(widthOf(value.getByTestId("bar-approved"))).toBeCloseTo(45, 5); // 90,000 of 2,00,000
    expect(widthOf(value.getByTestId("bar-paid"))).toBeCloseTo(45, 5);

    const flows = await chart("Money in and out, rupees");
    expect(await flows.findByText("₹26,250")).toBeInTheDocument(); // premiums collected
    expect(flows.getByText("₹90,000")).toBeInTheDocument(); // claims paid
    expect(widthOf(flows.getByTestId("bar-paid"))).toBe(100); // the largest value sets the axis
    expect(widthOf(flows.getByTestId("bar-collected"))).toBeCloseTo((26_250 / 90_000) * 100, 5);
    expect(widthOf(flows.getByTestId("bar-payouts"))).toBe(0); // zero stays zero, labelled ₹0
    expect(flows.getByText("₹0")).toBeInTheDocument();
  });

  it("FE-033: every chart can be viewed as a table and back", async () => {
    const gw = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin" });

    const claims = await chart("Claims by status");
    await claims.findByRole("button", { name: /Submitted: 1/ });
    await ui.user.click(claims.getByRole("button", { name: "Claims by status: view as table" }));
    const table = claims.getByRole("table", { name: "Claims by status" });
    expect(within(table).getByRole("columnheader", { name: "Status" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Share" })).toBeInTheDocument();
    expect(within(within(table).getByRole("row", { name: /Submitted/ })).getByText("50%")).toBeInTheDocument();
    expect(within(within(table).getByRole("row", { name: /Paid/ })).getByText("1")).toBeInTheDocument();
    expect(claims.queryByTestId("chart-readout")).not.toBeInTheDocument();
    const toggle = claims.getByRole("button", { name: "Claims by status: view as chart" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await ui.user.click(toggle);
    expect(claims.queryByRole("table")).not.toBeInTheDocument();
    expect(claims.getByTestId("chart-readout")).toBeInTheDocument();

    const flows = await chart("Money in and out, rupees");
    await flows.findByText("₹26,250");
    await ui.user.click(flows.getByRole("button", { name: "Money in and out, rupees: view as table" }));
    const money = flows.getByRole("table", { name: "Money in and out, rupees" });
    expect(within(within(money).getByRole("row", { name: /Claims paid/ })).getByText("₹90,000")).toBeInTheDocument();
    expect(within(money).queryByRole("columnheader", { name: "Share" })).not.toBeInTheDocument(); // not parts of a whole
  });

  it("FE-033: with no data every chart says so instead of drawing an empty frame", async () => {
    const gw = createFakeGateway();
    renderApp({ gateway: gw, as: "admin", route: "/admin" });
    expect(await screen.findAllByText("No policies yet")).toHaveLength(2);
    expect(screen.getByText("No claims yet")).toBeInTheDocument();
    expect(screen.getByText("No claim value yet")).toBeInTheDocument();
    expect(screen.getByText("No money has moved yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view as table/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("chart-readout")).not.toBeInTheDocument();
    // the KPI tiles still show the honest zeros
    expect(within(screen.getByText("Total policies", { selector: "dt" }).parentElement as HTMLElement).getByText("0")).toBeInTheDocument();
  });

  it("FE-033: net position carries an explicit label, not just a sign or a colour", async () => {
    const netCard = () => within(screen.getByText("Net position", { selector: "dt" }).parentElement as HTMLElement);

    // paid out more than collected -> negative
    const negative = renderApp({ gateway: await portfolio(), as: "admin", route: "/admin" });
    await waitFor(() => expect(netCard().getByText("-₹63,750")).toBeInTheDocument());
    expect(netCard().getByText("▼ Paid out more than collected")).toBeInTheDocument();
    negative.unmount();

    // only premiums collected -> positive
    const gw = createFakeGateway();
    await activePolicy(gw, "alice");
    const positive = renderApp({ gateway: gw, as: "admin", route: "/admin" });
    await waitFor(() => expect(netCard().getByText("₹6,000")).toBeInTheDocument());
    expect(netCard().getByText("▲ Collected more than paid out")).toBeInTheDocument();
    positive.unmount();

    // nothing yet -> break-even
    renderApp({ gateway: createFakeGateway(), as: "admin", route: "/admin" });
    expect(await screen.findByText("Break-even: collected equals paid out")).toBeInTheDocument();
  });

  it("FE-033: a failing billing summary or a down service leaves the other charts intact", async () => {
    const gw = await portfolio();
    gw.state.health.billing = "DOWN";
    gw.fail("GET", /^\/billing\/summary/, 502, "UPSTREAM_UNAVAILABLE", "The billing service is unavailable.", 3);
    renderApp({ gateway: gw, as: "admin", route: "/admin" });

    expect(await screen.findAllByText("The billing service is unavailable.")).not.toHaveLength(0);
    const status = await chart("Policies by status");
    expect(await status.findByRole("button", { name: /Active: 2/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Money in and out, rupees" })).not.toBeInTheDocument();

    expect(await screen.findByText(/5 of 6 services responding/)).toBeInTheDocument();
    expect(within(screen.getByTestId("svc-billing")).getByText("Down")).toBeInTheDocument();
    expect(screen.getByText("Degraded")).toBeInTheDocument();
  });
});
