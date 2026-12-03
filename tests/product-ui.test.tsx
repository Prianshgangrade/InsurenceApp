import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PlanInput } from "../src/api/types.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const plan = (over: Partial<PlanInput> = {}): PlanInput => ({
  product_type: "AUTO", name: "Auto Saver", tagline: "Low cost cover", description: "Basic cover.", min_coverage_inr: 100_000,
  max_coverage_inr: 1_000_000, indicative_rate_bps: 85, benefits: ["Own damage cover", "Theft cover"], exclusions: ["Wear and tear"],
  tags: ["budget"], ...over,
});

describe("product look and feel", () => {
  it("FE-029: the sign-in page and the dashboard carry the product voice; the dashboard has quick actions, product cards and clickable stats", async () => {
    const gw = createFakeGateway();
    const ui = renderApp({ gateway: gw, route: "/login" });
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(screen.getAllByText("Insurance that keeps its promises.").length).toBeGreaterThan(0);
    expect(screen.getByText(/Quotes in minutes for car, health and home/)).toBeInTheDocument();
    expect(screen.getByText("Drive with confidence.")).toBeInTheDocument();
    ui.unmount();

    const dash = renderApp({ gateway: gw, as: "alice", route: "/client" });
    expect(await screen.findByRole("heading", { name: "Welcome, Alice" })).toBeInTheDocument();
    expect(screen.getByText(/Get a quote in minutes, pay online and follow every claim step by step/)).toBeInTheDocument();

    // quick actions
    const actions = within(screen.getByRole("region", { name: "Quick actions" }));
    expect(actions.getByRole("link", { name: "Get a quote" })).toHaveAttribute("href", "/client/quotes/new");
    expect(actions.getByRole("link", { name: "Find my best plan" })).toHaveAttribute("href", "/client/plans?tab=find");
    expect(actions.getByRole("link", { name: "File a claim" })).toHaveAttribute("href", "/client/claims/new");
    expect(actions.getByRole("link", { name: "My details" })).toHaveAttribute("href", "/client/profile");

    // one card per product with its own line and call to action
    for (const [label, headline, cta, product] of [
      ["Auto insurance", "Drive with confidence.", "Explore car plans", "AUTO"],
      ["Health insurance", "Care for the people you love.", "Explore health plans", "HEALTH"],
      ["Home insurance", "Protect the place you call home.", "Explore home plans", "HOME"],
    ] as const) {
      const card = within(screen.getByRole("article", { name: label }));
      expect(card.getByText(headline)).toBeInTheDocument();
      expect(card.getByRole("link", { name: new RegExp(cta) })).toHaveAttribute("href", `/client/plans?product=${product}`);
    }
    expect(screen.getByText("Why people choose Insure")).toBeInTheDocument();
    expect(screen.getByText(/Did you know\?/)).toBeInTheDocument();
    expect(screen.getByText(/Demo environment: payments are simulated\./)).toBeInTheDocument(); // honest footer

    // the stat cards are links
    await dash.user.click(screen.getByText("Claims", { selector: "dt" }).closest("a") as HTMLElement); // the stat card, not the nav link
    expect(await screen.findByRole("heading", { name: "My claims" })).toBeInTheDocument();
    expect(dash.location()).toBe("/client/claims");
  });

  it("FE-029: a product card opens the plans page on that product, with its banner; the menu button toggles the mobile navigation", async () => {
    const gw = createFakeGateway();
    await gw.as("admin").post("/plans", plan());
    await gw.as("admin").post("/plans", plan({ product_type: "HEALTH", name: "Health Family Care", min_coverage_inr: 300_000, max_coverage_inr: 10_000_000 }));
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client" });
    await ui.user.click(await screen.findByRole("link", { name: /Explore car plans/ }));
    expect(await screen.findByRole("article", { name: "Auto Saver" })).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Health Family Care" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Product")).toHaveValue("AUTO");
    expect(screen.getByText(/Accidents, theft, fire and floods happen/)).toBeInTheDocument(); // the Auto banner

    const menu = screen.getByRole("button", { name: "Menu" });
    expect(menu).toHaveAttribute("aria-expanded", "false");
    await ui.user.click(menu);
    expect(menu).toHaveAttribute("aria-expanded", "true");
    await ui.user.click(screen.getByRole("link", { name: "Claims" }));
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false"); // closes after navigating
  });
});

describe("compare plans", () => {
  const seed = async (gw: ReturnType<typeof createFakeGateway>) => {
    const admin = gw.as("admin");
    await admin.post("/plans", plan());
    await admin.post("/plans", plan({ name: "Auto Shield Plus", indicative_rate_bps: 140, tags: ["comprehensive"], benefits: ["Own damage", "Theft", "Fire", "Flood"] }));
    await admin.post("/plans", plan({ name: "Auto Elite", min_coverage_inr: 500_000, max_coverage_inr: 5_000_000, indicative_rate_bps: 220 }));
    await admin.post("/plans", plan({ product_type: "HEALTH", name: "Health Family Care", min_coverage_inr: 300_000, max_coverage_inr: 10_000_000, indicative_rate_bps: 180 }));
  };

  it("FE-030: tick up to 3 plans, see them side by side with the lowest price marked, and manage the selection", async () => {
    const gw = createFakeGateway();
    await seed(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/plans" });
    await screen.findByRole("article", { name: "Auto Saver" });
    expect(screen.queryByRole("region", { name: "Plans to compare" })).not.toBeInTheDocument();

    await ui.user.click(screen.getByRole("checkbox", { name: "Compare Auto Saver" }));
    const bar = () => within(screen.getByRole("region", { name: "Plans to compare" }));
    expect(bar().getByText("Compare (1/3)")).toBeInTheDocument();
    expect(bar().getByRole("button", { name: "Compare plans" })).toBeDisabled(); // needs at least 2

    await ui.user.click(screen.getByRole("checkbox", { name: "Compare Auto Shield Plus" }));
    expect(bar().getByText("Compare (2/3)")).toBeInTheDocument();
    await ui.user.click(bar().getByRole("button", { name: "Compare plans" }));

    const dialog = within(screen.getByRole("dialog", { name: "Compare plans" }));
    const table = within(dialog.getByRole("table", { name: "Plan comparison" }));
    expect(table.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["", "Auto SaverLow cost cover", "Auto Shield PlusLow cost cover"]);
    const rowOf = (label: string) => within(table.getByText(label).closest("tr") as HTMLElement);
    expect(rowOf("Cover").getAllByText("₹1,00,000 – ₹10,00,000")).toHaveLength(2);
    expect(rowOf("Indicative rate").getByText("0.85% of cover / yr")).toBeInTheDocument();
    expect(rowOf("Indicative rate").getByText("1.40% of cover / yr")).toBeInTheDocument();
    const cost = rowOf("Yearly cost for ₹1,00,000"); // priced at one common cover amount
    expect(cost.getByText("₹850")).toBeInTheDocument();
    expect(cost.getByText("₹1,400")).toBeInTheDocument();
    expect(cost.getAllByText("Lowest")).toHaveLength(1); // only the cheaper one
    expect(within(cost.getByText("₹850").closest("td") as HTMLElement).getByText("Lowest")).toBeInTheDocument();
    expect(rowOf("Benefits").getByText("Flood")).toBeInTheDocument();
    await ui.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // a third is fine, a fourth is refused with a message; chips remove and clear
    await ui.user.click(screen.getByRole("checkbox", { name: "Compare Auto Elite" }));
    expect(bar().getByText("Compare (3/3)")).toBeInTheDocument();
    await ui.user.click(screen.getByRole("checkbox", { name: "Compare Health Family Care" }));
    expect(await screen.findByText("You can compare up to 3 plans at a time.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Compare Health Family Care" })).not.toBeChecked();
    await ui.user.click(bar().getByRole("button", { name: "Remove Auto Shield Plus from comparison" }));
    expect(bar().getByText("Compare (2/3)")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Compare Auto Shield Plus" })).not.toBeChecked();

    // plans from different covers: prices are only compared when every plan can offer the same cover
    await ui.user.click(bar().getByRole("button", { name: "Compare plans" }));
    const wide = within(screen.getByRole("table", { name: "Plan comparison" }));
    expect(wide.getByText("Yearly cost for ₹5,00,000")).toBeInTheDocument(); // the highest minimum cover
    await ui.user.click(screen.getByRole("button", { name: "Close" }));
    await ui.user.click(bar().getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("region", { name: "Plans to compare" })).not.toBeInTheDocument();
  });

  it("FE-030: search as you type finds plans without pressing Search, and Find-my-plan results can be compared too", async () => {
    const gw = createFakeGateway();
    await seed(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/plans" });
    await screen.findByRole("article", { name: "Auto Saver" });
    await ui.user.type(screen.getByLabelText("Search plans"), "family");
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1), { timeout: 3000 }); // no button press
    expect(screen.getByRole("article", { name: "Health Family Care" })).toBeInTheDocument();

    await ui.user.click(screen.getByRole("tab", { name: "Find my best plan" }));
    await ui.user.type(await screen.findByLabelText("Cover you want (₹)"), "500000");
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    await ui.user.click(await screen.findByRole("checkbox", { name: "Compare Auto Saver" }));
    await ui.user.click(screen.getByRole("checkbox", { name: "Compare Auto Shield Plus" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Plans to compare" })).getByRole("button", { name: "Compare plans" }));
    expect(await screen.findByRole("dialog", { name: "Compare plans" })).toBeInTheDocument();
  });
});
