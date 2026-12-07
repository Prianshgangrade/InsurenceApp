import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { daysLeft } from "../src/components/journey/PolicyCard.tsx";
import { deductibleFor } from "../src/components/journey/QuoteControls.tsx";
import type { Claim } from "../src/api/types.ts";
import { activePolicy, buyPolicy, createQuote, DECLINED_INPUT, HEALTH_INPUT, seedClaims } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

// FE-032: the client journeys (quote, quote result, policy card, claim tracker) have an insurer-grade look. The
// visuals add no new behaviour or data: they must stay accessible, keep the tested texts, and never show an
// estimated premium (only Underwriting prices a risk).
const slider = () => screen.getByRole("slider", { name: "Coverage amount slider" });
const coverField = () => screen.getByLabelText("Coverage amount (₹)");
const deductibleField = () => screen.getByLabelText("Deductible (₹)");
const dayIso = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe("FE-032: pure helpers", () => {
  it("FE-032: days left counts today and the end date, never goes below zero", () => {
    expect(daysLeft("2026-12-10", "2026-12-01")).toBe(10);
    expect(daysLeft("2026-12-01", "2026-12-01")).toBe(1);
    expect(daysLeft("2027-11-30", "2026-12-01")).toBe(365); // a fresh 365-day term
    expect(daysLeft("2026-11-30", "2026-12-01")).toBe(0);
  });

  it("FE-032: deductible quick picks are whole rupees (floor of the share of cover)", () => {
    expect(deductibleFor(500_000, 5)).toBe(25_000);
    expect(deductibleFor(500_000, 20)).toBe(100_000);
    expect(deductibleFor(100_001, 5)).toBe(5_000);
    expect(deductibleFor(500_000, 0)).toBe(0);
  });
});

describe("FE-032: quote journey", () => {
  it("FE-032: the coverage slider and the amount field stay in sync both ways", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    expect(slider()).toHaveAttribute("min", "100000");
    expect(slider()).toHaveAttribute("max", "5000000");

    fireEvent.change(slider(), { target: { value: "2500000" } });
    expect(coverField()).toHaveValue("2500000");

    await ui.user.clear(coverField());
    await ui.user.type(coverField(), "1000000");
    expect(slider()).toHaveValue("1000000");
    expect(slider()).toHaveAttribute("aria-valuetext", "₹10,00,000");
  });

  it("FE-032: preset chips set the cover and follow the chosen product", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    const presets = () => within(screen.getByRole("group", { name: "Popular cover amounts" }));

    await ui.user.click(presets().getByRole("button", { name: "₹5,00,000" }));
    expect(coverField()).toHaveValue("500000");
    expect(presets().getByRole("button", { name: "₹5,00,000" })).toHaveAttribute("aria-pressed", "true");
    expect(presets().getByRole("button", { name: "₹10,00,000" })).toHaveAttribute("aria-pressed", "false");

    // HEALTH has its own range and presets; switching resets the cover
    await ui.user.click(screen.getByRole("radio", { name: /Health insurance/ }));
    expect(slider()).toHaveAttribute("min", "300000");
    expect(coverField()).toHaveValue("");
    expect(presets().getByRole("button", { name: "₹3,00,000" })).toBeInTheDocument();
    expect(presets().queryByRole("button", { name: "₹1,00,000" })).not.toBeInTheDocument();
  });

  it("FE-032: deductible chips stay disabled until the cover is valid, then fill whole-rupee amounts", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    const chips = () => within(screen.getByRole("group", { name: "Deductible quick picks" }));
    for (const b of chips().getAllByRole("button")) expect(b).toBeDisabled();

    await ui.user.type(coverField(), "50"); // below the AUTO minimum: still not a valid cover
    for (const b of chips().getAllByRole("button")) expect(b).toBeDisabled();

    await ui.user.clear(coverField());
    await ui.user.type(coverField(), "500000");
    expect(chips().getAllByRole("button")).toHaveLength(4);
    for (const b of chips().getAllByRole("button")) expect(b).toBeEnabled();
    expect(chips().getByRole("button", { name: "No deductible" })).toHaveAttribute("aria-pressed", "true"); // default 0

    await ui.user.click(chips().getByRole("button", { name: /^5%/ }));
    expect(deductibleField()).toHaveValue("25000");
    expect(chips().getByRole("button", { name: /^5%/ })).toHaveAttribute("aria-pressed", "true");
    await ui.user.click(chips().getByRole("button", { name: /^20%/ }));
    expect(deductibleField()).toHaveValue("100000");
  });

  it("FE-032: the sticky 'Your cover' summary follows the form and never shows a premium estimate", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new?product=HEALTH" });
    await screen.findByLabelText("Do you smoke?");
    const summary = () => within(screen.getByRole("heading", { name: "Your cover", level: 2 }).closest("section") as HTMLElement);
    expect(summary().getByText("Health insurance")).toBeInTheDocument();
    expect(summary().getByText("Valid for 24 hours")).toBeInTheDocument();
    expect(summary().getByText("Cover").nextElementSibling).toHaveTextContent("—");

    await ui.user.click(within(screen.getByRole("group", { name: "Popular cover amounts" })).getByRole("button", { name: "₹10,00,000" }));
    await ui.user.click(within(screen.getByRole("group", { name: "Deductible quick picks" })).getByRole("button", { name: /^10%/ }));
    expect(summary().getByText("Cover").nextElementSibling).toHaveTextContent("₹10,00,000");
    expect(summary().getByText("Deductible").nextElementSibling).toHaveTextContent("₹1,00,000");
    // Underwriting is the only thing that prices: no premium appears anywhere on the form page
    expect(screen.queryByTestId("premium")).not.toBeInTheDocument();
    expect(screen.queryByText(/\/ year/)).not.toBeInTheDocument();
    expect(ui.gw.log.some((l) => l.method === "POST")).toBe(false);
  });

  it("FE-032: the numbered steps tick off as each section becomes valid", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    const step = (name: string) => within(screen.getByRole("list", { name: "Quote steps" })).getByText(name).closest("li") as HTMLElement;
    expect(within(screen.getByRole("list", { name: "Quote steps" })).getAllByRole("listitem")).toHaveLength(4);
    expect(step("Product")).toHaveTextContent("complete");
    expect(step("About you")).toHaveTextContent("to do");
    expect(step("Your cover")).toHaveTextContent("to do");
    expect(step("Details")).toHaveTextContent("to do");

    await ui.user.type(screen.getByLabelText("Your age"), "30");
    expect(step("About you")).toHaveTextContent("complete");
    await ui.user.click(within(screen.getByRole("group", { name: "Popular cover amounts" })).getByRole("button", { name: "₹5,00,000" }));
    expect(step("Your cover")).toHaveTextContent("complete");
    await ui.user.type(screen.getByLabelText("Vehicle age (years)"), "5");
    expect(step("Details")).toHaveTextContent("to do"); // mileage is still missing
    await ui.user.type(screen.getByLabelText("Annual mileage (km)"), "12000");
    expect(step("Details")).toHaveTextContent("complete");
  });

  it("FE-032: product tiles keep their radio semantics and show the selected state", async () => {
    const ui = renderApp({ as: "alice", route: "/client/quotes/new" });
    await screen.findByLabelText("Vehicle age (years)");
    const group = within(screen.getByRole("radiogroup", { name: "Insurance product" }));
    expect(group.getAllByRole("radio")).toHaveLength(3);
    expect(group.getByRole("radio", { name: /Auto insurance/ })).toHaveAttribute("aria-checked", "true");
    await ui.user.click(group.getByRole("radio", { name: /Home insurance/ }));
    expect(group.getByRole("radio", { name: /Home insurance/ })).toHaveAttribute("aria-checked", "true");
    expect(group.getByRole("radio", { name: /Auto insurance/ })).toHaveAttribute("aria-checked", "false");
  });
});

describe("FE-032: quote result", () => {
  it("FE-032: the premium hero, tiered risk gauge, expiry ring and next-steps timeline", async () => {
    const gw = createFakeGateway();
    const quote = await createQuote(gw, "alice", HEALTH_INPUT);
    renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${quote.id}` });

    const hero = within(await screen.findByRole("region", { name: "Your premium" }));
    expect(hero.getByTestId("premium")).toHaveTextContent("₹20,250");
    expect(hero.getByText("for ₹10,00,000 cover with a ₹50,000 deductible")).toBeInTheDocument();
    expect(hero.getByText("Medium · 56/100")).toBeInTheDocument();

    const meter = hero.getByRole("meter", { name: "Risk score" });
    expect(meter).toHaveAttribute("aria-valuenow", "56");
    expect(meter).toHaveAttribute("aria-valuemin", "0");
    expect(meter).toHaveAttribute("aria-valuemax", "100");
    for (const tier of ["Low", "Medium", "High", "Very high"]) expect(hero.getByText(tier)).toBeInTheDocument(); // tier ticks

    expect(screen.getByRole("img", { name: "Quote validity: 24 of 24 hours left" })).toBeInTheDocument();
    expect(screen.getByTestId("countdown").textContent).toMatch(/^23h 59m \d{2}s$/);

    const steps = within(screen.getByRole("list", { name: "What happens next" })).getAllByRole("listitem");
    expect(steps.map((li) => li.textContent?.replace(/^[✓\d]+/, ""))).toEqual([
      expect.stringContaining("Buy the policy"),
      expect.stringContaining("Pay the invoice"),
      expect.stringContaining("Your cover starts"),
    ]);
    expect(steps[0]).toHaveAttribute("aria-current", "step");
    expect(steps[1]).not.toHaveAttribute("aria-current");
  });

  it("FE-032: no expiry ring or timeline for an expired or declined quote; a bought quote moves the timeline on", async () => {
    const gw = createFakeGateway();
    const expired = await createQuote(gw, "alice");
    gw.state.quotes[0].expires_at = new Date(gw.now() - 1000).toISOString();
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/quotes/${expired.id}` });
    expect(await screen.findByText(/This quote has expired/)).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /Quote validity/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "What happens next" })).not.toBeInTheDocument();
    ui.unmount();

    const gw2 = createFakeGateway();
    const declined = await createQuote(gw2, "alice", DECLINED_INPUT);
    const ui2 = renderApp({ gateway: gw2, as: "alice", route: `/client/quotes/${declined.id}` });
    expect(await screen.findByText(/unable to offer cover/)).toBeInTheDocument();
    expect(screen.queryByTestId("premium")).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /Quote validity/ })).not.toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "Risk score" })).toHaveAttribute("aria-valuenow", "100");
    ui2.unmount();

    const gw3 = createFakeGateway();
    const { quote } = await buyPolicy(gw3, "alice");
    renderApp({ gateway: gw3, as: "alice", route: `/client/quotes/${quote.id}` });
    expect(await screen.findByText(/already bought a policy/)).toBeInTheDocument();
    const steps = within(screen.getByRole("list", { name: "What happens next" })).getAllByRole("listitem");
    expect(steps[0]).not.toHaveAttribute("aria-current"); // buying is done
    expect(steps[0]).toHaveTextContent("✓");
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    expect(screen.queryByRole("img", { name: /Quote validity/ })).not.toBeInTheDocument();
  });
});

describe("FE-032: policy card", () => {
  it("FE-032: an ACTIVE policy shows its number, cover and a days-left ring", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    gw.state.policies[0].end_date = dayIso(9); // today + 9 days -> 10 days left, today included
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });

    const card = within(await screen.findByRole("region", { name: "Policy card" }));
    expect(card.getByText(policy.policy_number)).toBeInTheDocument();
    expect(card.getByText("₹5,00,000")).toBeInTheDocument();
    expect(card.getByText("₹6,000 / yr")).toBeInTheDocument();
    expect(card.getByRole("img", { name: "Cover: 10 of 365 days left" })).toBeInTheDocument();
    expect(card.getByText("days left")).toBeInTheDocument();
    expect(card.queryByText("Awaiting payment")).not.toBeInTheDocument();
    // the detail page behind the card is unchanged
    expect(screen.getByRole("heading", { name: policy.policy_number })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "File a claim" })).toBeInTheDocument();
  });

  it("FE-032: a fresh ACTIVE policy has the whole 365-day term left", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    const card = within(await screen.findByRole("region", { name: "Policy card" }));
    expect(card.getByRole("img", { name: "Cover: 365 of 365 days left" })).toBeInTheDocument();
  });

  it("FE-032: a PENDING_PAYMENT policy says the cover has not started", async () => {
    const gw = createFakeGateway();
    const { policy } = await buyPolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    const card = within(await screen.findByRole("region", { name: "Policy card" }));
    expect(card.getByRole("img", { name: "Cover has not started: awaiting payment" })).toBeInTheDocument();
    expect(card.getByText("Awaiting payment")).toBeInTheDocument();
    expect(card.getByText("Starts once paid")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Pay now" })).toBeInTheDocument();
  });

  it("FE-032: CANCELLED and EXPIRED policies get a muted ring and no days left", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    gw.state.policies[0].status = "CANCELLED";
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    let card = within(await screen.findByRole("region", { name: "Policy card" }));
    expect(card.getByRole("img", { name: "Policy cancelled" })).toBeInTheDocument();
    expect(card.getByText("This policy was cancelled")).toBeInTheDocument();
    expect(card.queryByRole("img", { name: /days left/ })).not.toBeInTheDocument();
    ui.unmount();

    gw.state.policies[0].status = "ACTIVE";
    gw.state.policies[0].end_date = dayIso(-1); // the fake derives EXPIRED once the end date has passed
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    card = within(await screen.findByRole("region", { name: "Policy card" }));
    expect(card.getByRole("img", { name: "Policy expired" })).toBeInTheDocument();
  });
});

describe("FE-032: claim tracker", () => {
  const CASES: { status: Claim["status"]; steps: number; ticks: number; stage: RegExp }[] = [
    { status: "SUBMITTED", steps: 4, ticks: 0, stage: /A reviewer will pick it up/ },
    { status: "UNDER_REVIEW", steps: 4, ticks: 1, stage: /assessing your claim/ },
    { status: "APPROVED", steps: 4, ticks: 2, stage: /payout is being prepared/ },
    { status: "PAID", steps: 4, ticks: 4, stage: /payout has been sent/ },
    { status: "REJECTED", steps: 3, ticks: 2, stage: /could not be accepted/ },
  ];

  it.each(CASES)("FE-032: the tracker for a $status claim keeps its accessible structure", async ({ status, steps, ticks, stage }) => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const [claim] = seedClaims(gw, policy, 1, status);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });

    const tracker = within(await screen.findByRole("list", { name: "Claim progress" }));
    const items = tracker.getAllByRole("listitem");
    expect(items).toHaveLength(steps);
    const current = items.filter((li) => li.hasAttribute("aria-current"));
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("aria-current", "step");
    expect(current[0]).toHaveTextContent(status === "UNDER_REVIEW" ? "Under review" : status.charAt(0) + status.slice(1).toLowerCase());
    expect(items.filter((li) => li.textContent?.includes("✓"))).toHaveLength(ticks); // completed steps carry a tick
    expect(screen.getByTestId("claim-stage")).toHaveTextContent(stage);
  });

  it("FE-032: the status history stays newest-first with its notes", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const [claim] = seedClaims(gw, policy, 1, "UNDER_REVIEW");
    const at = (ms: number) => new Date(gw.now() + ms).toISOString();
    gw.state.claims[0].status_history = [
      { status: "SUBMITTED", changed_at: at(1000), changed_by_user_id: policy.owner_user_id, note: null },
      { status: "UNDER_REVIEW", changed_at: at(2000), changed_by_user_id: policy.owner_user_id, note: "Picked up by the claims team." },
    ];
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    const history = within(await screen.findByRole("list", { name: "Status history" }));
    const items = history.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Under review");
    expect(items[0]).toHaveTextContent("Picked up by the claims team.");
    expect(items[1]).toHaveTextContent("Submitted");
  });

  it("FE-032: the admin claim page shares the same tracker and history", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const [claim] = seedClaims(gw, policy, 1, "SUBMITTED");
    renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${claim.id}` });
    const tracker = within(await screen.findByRole("list", { name: "Claim progress" }));
    expect(tracker.getAllByRole("listitem")).toHaveLength(4);
    expect(tracker.getByText("Submitted").closest("li")).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("list", { name: "Status history" })).toBeInTheDocument();
    expect(screen.queryByTestId("claim-stage")).not.toBeInTheDocument(); // the plain-language note is client-only
  });
});
