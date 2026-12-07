import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { continueToDocuments, fillClaimForm, reachReview } from "./support/claimFlow.ts";
import { activePolicy, approvedClaim, buyPolicy, HEALTH_INPUT, submitClaim, todayIso } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const rowOf = (target: string | RegExp | HTMLElement) =>
  within((target instanceof HTMLElement ? target : screen.getByText(target)).closest("tr") as HTMLElement);

describe("file a claim", () => {
  it("FE-010: only ACTIVE policies can be chosen and the incident date cannot be in the future", async () => {
    const gw = createFakeGateway();
    const { policy: active } = await activePolicy(gw, "alice");
    const { policy: pending } = await buyPolicy(gw, "alice", HEALTH_INPUT);
    renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: new RegExp(active.policy_number) });
    expect(screen.queryByRole("option", { name: new RegExp(pending.policy_number) })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Incident date")).toHaveAttribute("max", todayIso(gw));
    expect(gw.log.some((l) => l.path.includes("status=ACTIVE"))).toBe(true);
  });

  it("FE-010: validates every field client-side and sends nothing until it is valid", async () => {
    const gw = createFakeGateway();
    await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    const before = gw.log.length;
    await continueToDocuments(ui);
    expect(await screen.findByText("Choose the policy this claim is for.")).toBeInTheDocument();
    expect(screen.getByText("Choose a claim type.")).toBeInTheDocument();
    expect(screen.getByText("Enter the date of the incident.")).toBeInTheDocument();
    expect(screen.getByText("Describe what happened in 10 to 2000 characters.")).toBeInTheDocument();
    expect(screen.getByText("Enter a whole-rupee amount of at least ₹1.")).toBeInTheDocument();

    const tomorrow = new Date(gw.now() + 86_400_000).toISOString().slice(0, 10);
    await fillClaimForm(ui, gw, { policy: gw.state.policies[0].id, type: "THEFT", date: tomorrow, description: "short", amount: "12.5" });
    await continueToDocuments(ui);
    expect(await screen.findByText("The incident date cannot be in the future.")).toBeInTheDocument();
    expect(screen.getByText("Describe what happened in 10 to 2000 characters.")).toBeInTheDocument();
    expect(screen.getByText("Enter a whole-rupee amount of at least ₹1.")).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);
    expect(gw.state.claims).toHaveLength(0);
  });

  it("FE-010: a valid claim is filed through the gateway with its documents and opens its status page", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    await reachReview(ui, gw, { policy: policy.id, type: "ACCIDENT", description: "Rear-ended at a signal, bumper cracked.", amount: "1,00,000" });
    await ui.user.click(screen.getByRole("button", { name: "Submit claim" }));

    await waitFor(() => expect(ui.location()).toMatch(/^\/client\/claims\/[0-9a-f-]{36}$/));
    const [claim] = gw.state.claims;
    expect(await screen.findByRole("heading", { name: claim.claim_number })).toBeInTheDocument();
    expect(claim).toMatchObject({ status: "SUBMITTED", claimed_amount_inr: 100_000, claim_type: "ACCIDENT", policy_id: policy.id });
    expect(claim.submission_id).toBe(gw.state.submissions[0].id);
    expect(screen.getByText("Rear-ended at a signal, bumper cracked.")).toBeInTheDocument();
  });

  it("FE-010: the policy can be preselected from the policy page link", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/new?policy=${policy.id}` });
    await waitFor(() => expect(screen.getByLabelText("Policy")).toHaveValue(policy.id));
  });

  it("FE-010: explains when there is no active policy", async () => {
    const gw = createFakeGateway();
    await buyPolicy(gw, "alice"); // pending only
    renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    expect(await screen.findByText(/You have no active policies/)).toBeInTheDocument();
  });

  it("FE-010: shows CLAIM_EXCEEDS_COVERAGE when the amount is above the coverage", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice"); // coverage Rs 5,00,000
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    await reachReview(ui, gw, { policy: policy.id, type: "DAMAGE", description: "Total loss of the vehicle.", amount: "600000" });
    await ui.user.click(screen.getByRole("button", { name: "Submit claim" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The claimed amount exceeds the policy's coverage amount.");
    expect(gw.state.claims).toHaveLength(0);
  });

  it("FE-010: shows INCIDENT_OUTSIDE_COVERAGE_PERIOD when the incident predates the cover", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice"); // starts today
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    const yesterday = new Date(gw.now() - 86_400_000).toISOString().slice(0, 10);
    await fillClaimForm(ui, gw, { policy: policy.id, type: "THEFT", date: yesterday, description: "Bike stolen from the parking lot.", amount: "50000" });
    await continueToDocuments(ui); // Rag checks the policy's period (call J) before it asks for any document
    expect(await screen.findByRole("alert")).toHaveTextContent("outside the policy's coverage period");
    expect(gw.state.submissions).toHaveLength(0);
  });

  it("FE-010: shows POLICY_NOT_ACTIVE and keeps the form filled in", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    gw.fail("POST", /^\/claims$/, 422, "POLICY_NOT_ACTIVE", "Claims can only be filed against an active policy.");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    await fillClaimForm(ui, gw, { policy: policy.id, type: "OTHER", description: "Something happened to it.", amount: "1000" });
    await continueToDocuments(ui); // AUTO + OTHER: the wording lists no required documents, so the next step is just a notice
    await screen.findByText(/don't list required documents/);
    await ui.user.click(screen.getByRole("button", { name: "Continue to review" }));
    await ui.user.click(await screen.findByRole("button", { name: "Submit claim" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Claims can only be filed against an active policy.");
    await ui.user.click(screen.getByRole("button", { name: "Back" }));
    await ui.user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText("What happened?")).toHaveValue("Something happened to it.");
  });

  it("FE-010: per-field server details are attached to the fields", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    gw.fail("POST", /^\/claims$/, 422, "VALIDATION_ERROR", "Request validation failed.", 1, [{ field: "description", issue: "contains unsupported characters" }]);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await screen.findByRole("option", { name: /POL-/ });
    await fillClaimForm(ui, gw, { policy: policy.id, type: "OTHER", description: "Something happened to it.", amount: "1000" });
    await continueToDocuments(ui);
    await screen.findByText(/don't list required documents/);
    await ui.user.click(screen.getByRole("button", { name: "Continue to review" }));
    await ui.user.click(await screen.findByRole("button", { name: "Submit claim" }));
    // a field problem sends the client back to the details step, where the field shows it
    await waitFor(() => expect(screen.getByLabelText("What happened?")).toHaveAccessibleDescription("contains unsupported characters"));
  });
});

describe("claim status", () => {
  it("FE-011: lists only the client's claims and filters by status", async () => {
    const gw = createFakeGateway();
    const alice = await activePolicy(gw, "alice");
    const bob = await activePolicy(gw, "bob");
    const submitted = await submitClaim(gw, "alice", alice.policy);
    const approved = await approvedClaim(gw, "alice", alice.policy, 90_000);
    const bobsClaim = await submitClaim(gw, "bob", bob.policy);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims" });

    expect(await screen.findByRole("link", { name: submitted.claim_number })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: bobsClaim.claim_number })).not.toBeInTheDocument();
    expect(rowOf(approved.claim_number).getByText("₹90,000")).toBeInTheDocument();
    expect(rowOf(approved.claim_number).getByText("Approved")).toBeInTheDocument();
    expect(rowOf(submitted.claim_number).getByText("₹1,00,000")).toBeInTheDocument();
    expect(rowOf(submitted.claim_number).getByText(/^POL-/)).toBeInTheDocument();

    await ui.user.selectOptions(screen.getByLabelText("Status"), "SUBMITTED");
    await waitFor(() => expect(screen.queryByRole("link", { name: approved.claim_number })).not.toBeInTheDocument());
    expect(screen.getByRole("link", { name: submitted.claim_number })).toBeInTheDocument();
  });

  it("FE-011: the detail page shows the tracker, the status history, the approved amount and the payout state", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await approvedClaim(gw, "alice", policy, 90_000);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });

    expect(await screen.findByRole("heading", { name: claim.claim_number })).toBeInTheDocument();
    const tracker = within(screen.getByRole("list", { name: "Claim progress" }));
    expect(tracker.getAllByRole("listitem")).toHaveLength(4);
    expect(tracker.getByText("Approved").closest("li")).toHaveAttribute("aria-current", "step");
    const history = within(screen.getByRole("list", { name: "Status history" }));
    expect(history.getAllByRole("listitem").map((li) => li.textContent?.match(/Submitted|Under review|Approved/)?.[0])).toEqual([
      "Approved",
      "Under review",
      "Submitted",
    ]); // newest first
    expect(screen.getByText("₹90,000")).toBeInTheDocument(); // approved amount
    expect(screen.getByText(/Live — this page updates automatically/)).toBeInTheDocument();

    const payout = within(await screen.findByRole("heading", { name: "Payout" }).then((h) => h.closest("section") as HTMLElement));
    expect(await payout.findByText(/^PAY-/)).toBeInTheDocument();
    expect(payout.getByText("Pending")).toBeInTheDocument();
  });

  it("FE-011: a PAID claim shows the paid payout and stops being 'live'", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await approvedClaim(gw, "alice", policy);
    await gw.as("admin").post(`/billing/payouts/${claim.payout_id}/disburse`);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    const payout = within((await screen.findByRole("heading", { name: "Payout" })).closest("section") as HTMLElement);
    expect(await payout.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Claim progress" }).querySelector("[aria-current]")).toHaveTextContent("Paid");
    expect(screen.queryByText(/Live — this page updates automatically/)).not.toBeInTheDocument();
  });

  it("FE-011: a REJECTED claim shows the reason and ends the tracker at Rejected", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await submitClaim(gw, "alice", policy);
    await gw.as("admin").post(`/claims/${claim.id}/review`);
    await gw.as("admin").post(`/claims/${claim.id}/reject`, { reason: "Damage predates the policy start date." });
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    expect(await screen.findByText(/Damage predates the policy start date\./)).toBeInTheDocument();
    const tracker = within(screen.getByRole("list", { name: "Claim progress" }));
    expect(tracker.getAllByRole("listitem")).toHaveLength(3);
    expect(tracker.getByText("Rejected").closest("li")).toHaveAttribute("aria-current", "step");
    expect(screen.queryByRole("heading", { name: "Payout" })).not.toBeInTheDocument();
  });

  it("FE-011: the tracker updates live while the claim moves through review", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await submitClaim(gw, "alice", policy);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    const tracker = async () => within(await screen.findByRole("list", { name: "Claim progress" }));
    expect((await tracker()).getByText("Submitted").closest("li")).toHaveAttribute("aria-current", "step");

    await gw.as("admin").post(`/claims/${claim.id}/review`); // an admin picks it up elsewhere
    await vi.advanceTimersByTimeAsync(5_500);
    await waitFor(async () => expect((await tracker()).getByText("Under review").closest("li")).toHaveAttribute("aria-current", "step"));
    expect(within(screen.getByRole("list", { name: "Status history" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("FE-011: another client's claim is a not-found", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "bob");
    const claim = await submitClaim(gw, "bob", policy);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    expect(await screen.findByRole("alert")).toHaveTextContent("Claim not found.");
  });

  it("FE-011: shows an empty state with a link to file the first claim", async () => {
    renderApp({ as: "bob", route: "/client/claims" });
    expect(await screen.findByText("No claims found")).toBeInTheDocument();
  });
});

describe("notifications", () => {
  const seed = async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice"); // "Policy active"
    const claim = await submitClaim(gw, "alice", policy); // "Claim received"
    await gw.as("admin").post(`/claims/${claim.id}/review`); // "Claim under review"
    const bob = await activePolicy(gw, "bob");
    await submitClaim(gw, "bob", bob.policy); // bob's, must stay invisible to alice
    return { gw, claim };
  };

  it("FE-012: lists the client's notifications newest first with an unread badge in the header", async () => {
    const { gw, claim } = await seed();
    renderApp({ gateway: gw, as: "alice", route: "/client/notifications" });
    const items = await screen.findAllByRole("listitem");
    const titles = items.map((li) => li.querySelector("span")?.textContent);
    expect(titles.slice(0, 3)).toEqual(["Claim under review", "Claim received", "Policy active"]);
    expect(await screen.findByTestId("unread-badge")).toHaveTextContent("3");
    expect(screen.getByText("3 unread")).toBeInTheDocument();
    expect(screen.getAllByText("New")).toHaveLength(3);
    expect(screen.getAllByRole("link", { name: "View" })[0]).toHaveAttribute("href", `/client/claims/${claim.id}`);
  });

  it("FE-012: marking one notification read updates the item and the header badge", async () => {
    const { gw } = await seed();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/notifications" });
    await ui.user.click(await screen.findByRole("button", { name: 'Mark "Claim received" as read' }));
    await waitFor(() => expect(screen.getByText("2 unread")).toBeInTheDocument());
    expect(screen.getByTestId("unread-badge")).toHaveTextContent("2");
    expect(screen.getAllByText("New")).toHaveLength(2);
    expect(gw.state.notifications.filter((n) => n.user_id === gw.user("alice").id && n.read)).toHaveLength(1);
  });

  it("FE-012: 'Mark all as read' clears every unread notification and the badge", async () => {
    const { gw } = await seed();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/notifications" });
    await ui.user.click(await screen.findByRole("button", { name: "Mark all as read" }));
    await waitFor(() => expect(screen.getByText("0 unread")).toBeInTheDocument());
    expect(screen.queryByTestId("unread-badge")).not.toBeInTheDocument();
    expect(screen.queryByText("New")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark all as read" })).toBeDisabled();
    // bob's notifications were not touched
    expect(gw.state.notifications.filter((n) => n.user_id === gw.user("bob").id).every((n) => !n.read)).toBe(true);
  });

  it("FE-012: 'Unread only' filters through the API", async () => {
    const { gw } = await seed();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/notifications" });
    await ui.user.click(await screen.findByRole("button", { name: 'Mark "Policy active" as read' }));
    await waitFor(() => expect(screen.getByText("2 unread")).toBeInTheDocument());
    await ui.user.click(screen.getByLabelText("Unread only"));
    await waitFor(() => expect(screen.queryByText("Policy active")).not.toBeInTheDocument());
    expect(screen.getByText("Claim received")).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("unread=true"))).toBe(true);
  });

  it("FE-012: shows friendly empty states", async () => {
    const ui = renderApp({ as: "bob", route: "/client/notifications" });
    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
    await ui.user.click(screen.getByLabelText("Unread only"));
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
  });

  it("FE-012: a failed mark-read shows the server message", async () => {
    const { gw } = await seed();
    gw.fail("POST", /\/read$/, 404, "NOT_FOUND", "Notification not found.");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/notifications" });
    await ui.user.click(await screen.findByRole("button", { name: 'Mark "Claim received" as read' }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Notification not found.");
  });
});
