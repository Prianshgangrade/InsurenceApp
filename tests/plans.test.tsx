import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PlanInput } from "../src/api/types.ts";
import { createFakeGateway, type FakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const plan = (over: Partial<PlanInput> = {}): PlanInput => ({
  product_type: "AUTO",
  name: "Auto Saver",
  tagline: "Low cost cover for careful drivers",
  description: "Basic cover for budget drivers.",
  min_coverage_inr: 100_000,
  max_coverage_inr: 1_000_000,
  indicative_rate_bps: 85,
  benefits: ["Own damage cover", "Theft cover", "Fire cover", "24x7 support"],
  exclusions: ["Wear and tear"],
  tags: ["budget", "theft-protection"],
  ...over,
});

/** Active: Auto Saver (4 benefits), Auto Shield Plus (5), Auto Elite (10L+), Health Family Care. Archived: Old Auto Basic. */
async function catalogue(gw: FakeGateway) {
  const admin = gw.as("admin");
  await admin.post("/plans", plan());
  await admin.post("/plans", plan({ name: "Auto Shield Plus", tagline: "Complete protection", indicative_rate_bps: 140, benefits: ["Own damage", "Theft", "Fire", "Flood", "Roadside help"], tags: ["comprehensive", "zero-depreciation"] }));
  await admin.post("/plans", plan({ name: "Auto Elite", min_coverage_inr: 1_000_000, max_coverage_inr: 5_000_000, indicative_rate_bps: 220, tags: ["premium"] }));
  await admin.post("/plans", plan({ product_type: "HEALTH", name: "Health Family Care", tagline: "Cover for the whole family", min_coverage_inr: 300_000, max_coverage_inr: 10_000_000, indicative_rate_bps: 180, tags: ["family", "cashless"] }));
  const old = await admin.post<{ id: string }>("/plans", plan({ name: "Old Auto Basic" }));
  await admin.post(`/plans/${old.id}/archive`);
}
const card = (name: string) => within(screen.getByRole("article", { name }));

describe("client plans", () => {
  it("FE-023: browse shows active plans with cover, indicative price and benefits; search, product and tag filters work; archived plans are hidden", async () => {
    const gw = createFakeGateway();
    await catalogue(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/plans" });
    expect(await screen.findByRole("article", { name: "Auto Saver" })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(4);
    expect(screen.queryByRole("article", { name: "Old Auto Basic" })).not.toBeInTheDocument(); // archived: invisible to clients

    const saver = card("Auto Saver");
    expect(saver.getByText("Cover ₹1,00,000 – ₹10,00,000")).toBeInTheDocument();
    expect(saver.getByText(/about ₹850 a year for ₹1,00,000 \(indicative\)/)).toBeInTheDocument(); // 85 bps of 1,00,000, rounded half up
    expect(saver.getByText("~0.85% of cover / yr")).toBeInTheDocument();
    expect(saver.getByText("budget")).toBeInTheDocument();
    expect(saver.queryByText("24x7 support")).not.toBeInTheDocument(); // only the first 3 benefits until expanded
    await ui.user.click(saver.getByRole("button", { name: "Show details" }));
    expect(saver.getByText("24x7 support")).toBeInTheDocument();
    expect(saver.getByText("Wear and tear")).toBeInTheDocument(); // exclusions
    expect(saver.getByRole("link", { name: "Get a quote" })).toHaveAttribute("href", "/client/quotes/new?product=AUTO&coverage=100000");

    await ui.user.type(screen.getByLabelText("Search plans"), "family");
    await ui.user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    expect(screen.getByRole("article", { name: "Health Family Care" })).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("q=family"))).toBe(true);

    await ui.user.clear(screen.getByLabelText("Search plans"));
    await ui.user.click(screen.getByRole("button", { name: "Search" }));
    await ui.user.selectOptions(screen.getByLabelText("Product"), "AUTO");
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(3));
    await ui.user.click(screen.getByRole("button", { name: "budget" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "budget" })).toHaveAttribute("aria-pressed", "true");
    expect(gw.log.some((l) => l.path.includes("tag=budget"))).toBe(true);
    await ui.user.type(screen.getByLabelText("Search plans"), "nothing like this");
    await ui.user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("No plans match")).toBeInTheDocument();
  });

  it("FE-023: paginates the catalogue", async () => {
    const gw = createFakeGateway();
    for (let i = 0; i < 8; i++) await gw.as("admin").post("/plans", plan({ name: `Auto Plan ${i + 10}` }));
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/plans" });
    expect(await screen.findByText(/Page 1 of 2 · 8 results/)).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(6);
    await ui.user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
  });

  const open = async (gw: FakeGateway) => {
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/plans?tab=find" });
    await screen.findByLabelText("Cover you want (₹)");
    return ui;
  };

  it("FE-024: finding the best plan validates first, ranks plans, explains the match, and links to a prefilled quote", async () => {
    const gw = createFakeGateway();
    await catalogue(gw);
    const ui = await open(gw);
    const before = gw.log.length;
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    expect(await screen.findByText(/Enter a whole-rupee amount between ₹1,00,000 and ₹50,00,000/)).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);

    await ui.user.type(screen.getByLabelText("Cover you want (₹)"), "500000");
    await ui.user.type(screen.getByLabelText("Yearly budget (₹, optional)"), "8000");
    await ui.user.click(screen.getByRole("button", { name: "comprehensive" }));
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));

    const best = await screen.findByRole("article", { name: "Auto Shield Plus" });
    const articles = screen.getAllByRole("article");
    expect(articles.map((a) => a.getAttribute("aria-label"))).toEqual(["Auto Shield Plus", "Auto Saver"]); // Elite (10L+), Health and archived plans excluded
    const b = within(best);
    expect(b.getByText("Best match for you")).toBeInTheDocument();
    expect(b.getByText("Match score 95/100")).toBeInTheDocument(); // 40 cover + 30 budget + 20 priorities + 5 benefits
    expect(b.getByText(/About ₹7,000 a year, within your ₹8,000 budget/)).toBeInTheDocument();
    expect(b.getByText(/Matches 1 of your 1 priorities: comprehensive/)).toBeInTheDocument();
    expect(b.getByText(/Includes 5 benefits/)).toBeInTheDocument();
    expect(within(articles[1]).queryByText("Best match for you")).not.toBeInTheDocument();
    expect(within(articles[1]).getByText(/Matches 0 of your 1 priorities/)).toBeInTheDocument();
    expect(b.getByRole("link", { name: "Get a quote" })).toHaveAttribute("href", "/client/quotes/new?product=AUTO&coverage=500000");

    await ui.user.click(b.getByRole("link", { name: "Get a quote" }));
    expect(await screen.findByLabelText("Coverage amount (₹)")).toHaveValue("500000"); // the quote form is prefilled
  });

  it("FE-024: budget fit is explained, an unaffordable budget still returns plans, and impossible cover is explained", async () => {
    const gw = createFakeGateway();
    await catalogue(gw);
    const ui = await open(gw);
    await ui.user.type(screen.getByLabelText("Cover you want (₹)"), "500000");
    await ui.user.type(screen.getByLabelText("Yearly budget (₹, optional)"), "3000");
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    expect(await screen.findByText(/About ₹4,250 a year, 42% over your ₹3,000 budget/)).toBeInTheDocument();

    await ui.user.clear(screen.getByLabelText("Cover you want (₹)"));
    await ui.user.type(screen.getByLabelText("Cover you want (₹)"), "5000000");
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1)); // only Auto Elite reaches 50 lakh
    expect(screen.getByRole("article", { name: "Auto Elite" })).toBeInTheDocument();

    await ui.user.selectOptions(screen.getByLabelText("Insurance type"), "HOME");
    await ui.user.clear(screen.getByLabelText("Cover you want (₹)"));
    await ui.user.type(screen.getByLabelText("Cover you want (₹)"), "1000000");
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    expect(await screen.findByText(/No home insurance plan covers ₹10,00,000/)).toBeInTheDocument();

    gw.fail("POST", /^\/plans\/recommend$/, 502, "UPSTREAM_UNAVAILABLE", "The policy service is unavailable.");
    await ui.user.click(screen.getByRole("button", { name: "Find my best plan" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The policy service is unavailable.");
  });
});

describe("admin plans", () => {
  const fillPlan = async (ui: ReturnType<typeof renderApp>, name: string, extra: { min?: string; max?: string; rate?: string; tags?: string } = {}) => {
    await ui.user.clear(screen.getByLabelText("Name"));
    await ui.user.type(screen.getByLabelText("Name"), name);
    await ui.user.clear(screen.getByLabelText("Indicative rate (basis points)"));
    await ui.user.type(screen.getByLabelText("Indicative rate (basis points)"), extra.rate ?? "120");
    if (extra.min) {
      await ui.user.clear(screen.getByLabelText("Minimum cover (₹)"));
      await ui.user.type(screen.getByLabelText("Minimum cover (₹)"), extra.min);
    }
    if (extra.max) {
      await ui.user.clear(screen.getByLabelText("Maximum cover (₹)"));
      await ui.user.type(screen.getByLabelText("Maximum cover (₹)"), extra.max);
    }
    await ui.user.type(screen.getByLabelText("Tags"), extra.tags ?? "family, budget");
  };

  it("FE-025: lists every plan with filters, creates a plan (validated), rejects duplicates, edits, archives and restores", async () => {
    const gw = createFakeGateway();
    await catalogue(gw);
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/plans" });
    expect(await screen.findByText("Old Auto Basic")).toBeInTheDocument(); // admins see archived plans too
    const row = (name: string) => within(screen.getByText(name).closest("tr") as HTMLElement);
    expect(row("Old Auto Basic").getByText("Archived")).toBeInTheDocument();
    expect(row("Auto Saver").getByText("₹1,00,000 – ₹10,00,000")).toBeInTheDocument();
    expect(row("Auto Saver").getByText("0.85%")).toBeInTheDocument();
    await ui.user.selectOptions(screen.getByLabelText("Status"), "ARCHIVED");
    await waitFor(() => expect(screen.queryByText("Auto Saver")).not.toBeInTheDocument());
    await ui.user.selectOptions(screen.getByLabelText("Status"), "");
    await ui.user.selectOptions(screen.getByLabelText("Product"), "HEALTH");
    await waitFor(() => expect(screen.queryByText("Auto Saver")).not.toBeInTheDocument());
    expect(screen.getByText("Health Family Care")).toBeInTheDocument();
    await ui.user.selectOptions(screen.getByLabelText("Product"), "");

    // client-side validation: nothing is sent
    await ui.user.click(screen.getByRole("button", { name: "Add plan" }));
    const before = gw.log.length;
    await ui.user.click(screen.getByRole("button", { name: "Create plan" }));
    expect(await screen.findByText("Give the plan a name of 3 to 80 characters.")).toBeInTheDocument();
    expect(screen.getByText(/Enter a rate of 10 to 2000 basis points/)).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);
    await fillPlan(ui, "Auto Family Cruiser", { min: "500000", max: "400000", tags: "Family Budget!" });
    await ui.user.click(screen.getByRole("button", { name: "Create plan" }));
    expect(await screen.findByText("Maximum cover must be higher than the minimum.")).toBeInTheDocument();
    expect(screen.getByText(/Tags use lower-case letters, digits and hyphens/)).toBeInTheDocument();

    // a valid plan is created, with benefits one per line
    await ui.user.clear(screen.getByLabelText("Maximum cover (₹)"));
    await ui.user.type(screen.getByLabelText("Maximum cover (₹)"), "2000000");
    await ui.user.clear(screen.getByLabelText("Tags"));
    await ui.user.type(screen.getByLabelText("Tags"), "family, budget");
    await ui.user.type(screen.getByLabelText("Benefits (one per line)"), "Own damage cover{enter}Child seat cover");
    await ui.user.click(screen.getByRole("button", { name: "Create plan" }));
    expect(await screen.findByText("Auto Family Cruiser")).toBeInTheDocument();
    const created = gw.state.plans.find((p) => p.name === "Auto Family Cruiser")!;
    expect(created).toMatchObject({ status: "ACTIVE", min_coverage_inr: 500_000, max_coverage_inr: 2_000_000, indicative_rate_bps: 120, tags: ["family", "budget"], benefits: ["Own damage cover", "Child seat cover"] });
    expect(gw.state.audit.some((e) => e.event_type === "PLAN_CREATED" && e.entity_type === "PLAN" && e.entity_id === created.id)).toBe(true);

    // the same name in another case is refused by the server and shown on the name field
    await ui.user.click(screen.getByRole("button", { name: "Add plan" }));
    await fillPlan(ui, "AUTO SAVER");
    await ui.user.click(screen.getByRole("button", { name: "Create plan" }));
    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("A plan with this name already exists for this product."));
    await ui.user.click(screen.getByRole("button", { name: "Cancel" }));

    // edit: pre-filled, saved
    await ui.user.click(screen.getByRole("button", { name: "Edit Auto Saver" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Auto Saver");
    expect(screen.getByLabelText("Indicative rate (basis points)")).toHaveValue("85");
    await ui.user.clear(screen.getByLabelText("Indicative rate (basis points)"));
    await ui.user.type(screen.getByLabelText("Indicative rate (basis points)"), "95");
    await ui.user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(row("Auto Saver").getByText("0.95%")).toBeInTheDocument());

    // archive and restore
    await ui.user.click(screen.getByRole("button", { name: "Archive Auto Saver" }));
    expect(await screen.findByText("Auto Saver is now archived.")).toBeInTheDocument();
    await waitFor(() => expect(row("Auto Saver").getByText("Archived")).toBeInTheDocument());
    await ui.user.click(screen.getByRole("button", { name: "Restore Auto Saver" }));
    await waitFor(() => expect(row("Auto Saver").getByText("Active")).toBeInTheDocument());
    expect(gw.state.audit.map((e) => e.event_type)).toEqual(expect.arrayContaining(["PLAN_UPDATED", "PLAN_ARCHIVED", "PLAN_RESTORED"]));
  });

  it("FE-025: a CLIENT cannot open the admin plans page", async () => {
    const ui = renderApp({ as: "alice", route: "/admin/plans" });
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
    fireEvent.click(document.body);
  });
});
