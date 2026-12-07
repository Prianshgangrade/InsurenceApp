import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

describe("public landing page", () => {
  it("FE-031: anonymous visitors at / see the product story: hero, three product tiles with real cover ranges, four steps, privacy, CTAs to /login, honest footer; no API call is made", async () => {
    const gw = createFakeGateway();
    const ui = renderApp({ gateway: gw, route: "/" });

    // hero
    expect(await screen.findByRole("heading", { level: 1, name: "Insurance that keeps its promises." })).toBeInTheDocument();
    expect(ui.location()).toBe("/"); // no redirect to /login any more
    expect(screen.getByText(/Get a quote in minutes, pay online and follow every claim step by step/)).toBeInTheDocument();
    const glance = within(screen.getByRole("list", { name: "At a glance" }));
    for (const chip of ["Quote valid for 24 hours", "Cover runs for 365 days", "Your details are encrypted"]) expect(glance.getByText(chip)).toBeInTheDocument();

    // products: one tile each, with the real cover range of context/04 section 1.1
    for (const [label, headline, range] of [
      ["Auto insurance", "Drive with confidence.", "Cover ₹1,00,000 – ₹50,00,000"],
      ["Health insurance", "Care for the people you love.", "Cover ₹3,00,000 – ₹1,00,00,000"],
      ["Home insurance", "Protect the place you call home.", "Cover ₹10,00,000 – ₹5,00,00,000"],
    ] as const) {
      const tile = within(screen.getByRole("article", { name: label }));
      expect(tile.getByRole("heading", { level: 3, name: headline })).toBeInTheDocument();
      expect(tile.getByText(range)).toBeInTheDocument();
      expect(tile.getByRole("link", { name: /Sign in to get a quote/ })).toHaveAttribute("href", "/login");
    }

    // how it works: four steps in order
    const steps = within(screen.getByRole("list", { name: "Steps" }));
    expect(steps.getAllByRole("listitem")).toHaveLength(4);
    expect(steps.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Choose", "Get your quote", "Pay and you're covered", "Claim and track"]);
    expect(steps.getByText(/payments are simulated in this demo/)).toBeInTheDocument();

    // privacy
    const privacy = within(screen.getByRole("heading", { name: "Your details stay yours" }).closest("section") as HTMLElement);
    expect(privacy.getByText("Only you can reveal the full values", { exact: false })).toBeInTheDocument();
    expect(privacy.getByText("ABCDE****F")).toBeInTheDocument(); // an illustrative masked example

    // anchor navigation in the header, and every call to action goes to /login
    const nav = within(screen.getByRole("navigation", { name: "Sections" }));
    expect(nav.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Products", "#products"], ["How it works", "#how"], ["Why Insure", "#why"], ["Privacy", "#privacy"], ["FAQ", "#faq"],
    ]);
    for (const id of ["products", "how", "why", "privacy", "faq"]) expect(document.getElementById(id)).not.toBeNull(); // every anchor has a target
    expect(screen.getByRole("link", { name: "Get started" })).toHaveAttribute("href", "/login");
    expect(screen.getByRole("link", { name: "See how it works" })).toHaveAttribute("href", "#how");
    const signIns = screen.getAllByRole("link", { name: "Sign in" });
    expect(signIns.length).toBeGreaterThanOrEqual(3); // header, closing band, footer
    for (const link of signIns) expect(link).toHaveAttribute("href", "/login");

    // dark footer with the honest demo note
    const footer = within(screen.getByRole("contentinfo"));
    expect(footer.getByText("Demo environment: payments are simulated.")).toBeInTheDocument();
    expect(footer.getByText("Insurance that keeps its promises.")).toBeInTheDocument();

    // nothing was requested from the API, and no invented numbers: no stars, counts or testimonials
    expect(gw.log).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/\b\d[\d,.]*\s?(\+|million|lakh customers|customers|reviews|stars)|24\/7|instant payout/i);
  });

  it("FE-031: the FAQ is an accordion: one answer open at a time, with aria-expanded", async () => {
    renderApp({ route: "/" });
    await screen.findByRole("heading", { level: 1 });
    const faq = within(screen.getByRole("heading", { name: "Questions people ask before they buy" }).closest("section") as HTMLElement);
    const buttons = faq.getAllByRole("button");
    expect(buttons).toHaveLength(8);
    expect(buttons.every((b) => b.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(faq.queryByText(/valid for 24 hours from the moment you get it/)).not.toBeInTheDocument();

    const [quote, start] = buttons;
    const { default: userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup();
    await user.click(quote);
    expect(quote).toHaveAttribute("aria-expanded", "true");
    expect(faq.getByText(/valid for 24 hours from the moment you get it/)).toBeInTheDocument();

    await user.click(start); // opening another closes the first
    expect(quote).toHaveAttribute("aria-expanded", "false");
    expect(start).toHaveAttribute("aria-expanded", "true");
    expect(faq.queryByText(/valid for 24 hours from the moment you get it/)).not.toBeInTheDocument();
    expect(faq.getByText(/Your cover starts on the day your premium is paid and runs for 365 days/)).toBeInTheDocument();

    await user.click(start); // and it closes again
    expect(start).toHaveAttribute("aria-expanded", "false");
    expect(faq.queryByText(/runs for 365 days/)).not.toBeInTheDocument();
  });

  it("FE-031: the mobile menu button toggles the section links; signed-in users never see the landing page; /login is unchanged", async () => {
    const gw = createFakeGateway();
    const ui = renderApp({ gateway: gw, route: "/" });
    const menu = await screen.findByRole("button", { name: "Menu" });
    expect(menu).toHaveAttribute("aria-expanded", "false");
    await ui.user.click(menu);
    expect(menu).toHaveAttribute("aria-expanded", "true");
    await ui.user.click(within(screen.getByRole("navigation", { name: "Sections" })).getByRole("link", { name: "FAQ" }));
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false"); // closes after choosing a section
    ui.unmount();

    const client = renderApp({ gateway: gw, as: "alice", route: "/" });
    expect(await screen.findByRole("heading", { name: "Welcome, Alice" })).toBeInTheDocument();
    expect(client.location()).toBe("/client");
    client.unmount();

    const admin = renderApp({ gateway: gw, as: "admin", route: "/" });
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(admin.location()).toBe("/admin");
    admin.unmount();

    window.localStorage.clear(); // sign out, otherwise /login rightly redirects a signed-in user home
    const login = renderApp({ gateway: createFakeGateway(), route: "/login" });
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Insurance that keeps its promises." })).not.toBeInTheDocument();
    expect(login.location()).toBe("/login");
  });

  it("FE-031: the landing's Sign in link leads to the sign-in page", async () => {
    const ui = renderApp({ route: "/" });
    await ui.user.click(within(await screen.findByRole("banner")).getByRole("link", { name: "Sign in" }));
    await waitFor(() => expect(ui.location()).toBe("/login"));
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
  });
});
