import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { activePolicy, approvedClaim, seedClaims, submitClaim } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const rowOf = (target: string | RegExp | HTMLElement) =>
  within((target instanceof HTMLElement ? target : screen.getByText(target)).closest("tr") as HTMLElement);

/** alice + bob each have an active policy; claims in every state. */
async function portfolio() {
  const gw = createFakeGateway();
  const alice = await activePolicy(gw, "alice");
  const bob = await activePolicy(gw, "bob");
  const submitted = await submitClaim(gw, "alice", alice.policy, { claimed_amount_inr: 100_000 });
  const review = await submitClaim(gw, "bob", bob.policy, { claimed_amount_inr: 70_000 });
  await gw.as("admin").post(`/claims/${review.id}/review`);
  const approved = await approvedClaim(gw, "alice", alice.policy, 90_000);
  const rejectedBase = await submitClaim(gw, "bob", bob.policy);
  await gw.as("admin").post(`/claims/${rejectedBase.id}/review`);
  await gw.as("admin").post(`/claims/${rejectedBase.id}/reject`, { reason: "Not covered by the policy terms." });
  return { gw, alice, bob, submitted, review, approved, rejected: rejectedBase };
}

describe("admin claims queue", () => {
  it("FE-015: the default queue shows only SUBMITTED and UNDER_REVIEW claims", async () => {
    const { gw, submitted, review, approved, rejected } = await portfolio();
    renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    expect(await screen.findByRole("link", { name: submitted.claim_number })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: review.claim_number })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: approved.claim_number })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: rejected.claim_number })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Show")).toHaveValue("OPEN");
  });

  it("FE-015: each row shows the underwriting risk score, amounts and the valid action buttons", async () => {
    const { gw, submitted, review } = await portfolio();
    renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    const s = rowOf(await screen.findByRole("link", { name: submitted.claim_number }));
    expect(await s.findByText("Low · 33/100")).toBeInTheDocument(); // risk of the claim's policy (vector 1)
    expect(s.getByText("₹1,00,000")).toBeInTheDocument(); // claimed
    expect(s.getByText("₹90,000")).toBeInTheDocument(); // max payable: 1,00,000 - 10,000 deductible
    expect(s.getByRole("button", { name: "Review" })).toBeInTheDocument();
    expect(s.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();

    const r = rowOf(screen.getByRole("link", { name: review.claim_number }));
    expect(r.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(r.getByRole("button", { name: "Reject" })).toBeInTheDocument();
    expect(r.queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
    expect(r.getByText("₹60,000")).toBeInTheDocument(); // 70,000 - 10,000
  });

  it("FE-015: the Review button in the queue moves the claim to UNDER_REVIEW and swaps the buttons", async () => {
    const { gw, submitted } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    const row = rowOf(await screen.findByRole("link", { name: submitted.claim_number }));
    await ui.user.click(row.getByRole("button", { name: "Review" }));
    await waitFor(() => expect(rowOf(submitted.claim_number).getByRole("button", { name: "Approve" })).toBeInTheDocument());
    expect(gw.state.claims.find((c) => c.id === submitted.id)?.status).toBe("UNDER_REVIEW");
    expect(gw.state.claims.find((c) => c.id === submitted.id)?.reviewer_user_id).toBe(gw.user("admin").id);
  });

  it("FE-015: approve and reject work straight from the queue; approved claims then offer a payout", async () => {
    const { gw, review } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    const row = rowOf(await screen.findByRole("link", { name: review.claim_number }));
    await ui.user.click(row.getByRole("button", { name: "Approve" }));
    expect(screen.getByLabelText("Approved amount (₹)")).toHaveValue("60000");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === review.id)?.status).toBe("APPROVED"));
    expect(gw.state.payouts.find((p) => p.claim_id === review.id)).toMatchObject({ amount_inr: 60_000, status: "PENDING" });

    await ui.user.selectOptions(screen.getByLabelText("Show"), "APPROVED");
    const approvedRow = rowOf(await screen.findByRole("link", { name: review.claim_number }));
    await ui.user.click(await approvedRow.findByRole("button", { name: "Disburse payout" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm payout" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === review.id)?.status).toBe("PAID"));
    expect(gw.state.payouts.find((p) => p.claim_id === review.id)?.status).toBe("PAID");
  });

  it("FE-015: filters by a single status through the API, with the right buttons per status", async () => {
    const { gw, approved, rejected } = await portfolio();
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    await screen.findByLabelText("Show");
    await ui.user.selectOptions(screen.getByLabelText("Show"), "REJECTED");
    const row = rowOf(await screen.findByRole("link", { name: rejected.claim_number }));
    expect(row.getByText(/No actions available/)).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("status=REJECTED"))).toBe(true);
    await ui.user.selectOptions(screen.getByLabelText("Show"), "ALL");
    expect(await screen.findByRole("link", { name: approved.claim_number })).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(5); // header + 4 claims
  });

  it("FE-015: paginates the queue (20 per page) and says when the queue is empty", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    seedClaims(gw, policy, 25);
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    expect(await screen.findByText(/Page 1 of 2 · 25 results/)).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(21); // header + 20
    await ui.user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText(/Page 2 of 2/)).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(6);
    ui.unmount();

    renderApp({ as: "admin", route: "/admin/claims" });
    expect(await screen.findByText("The queue is empty")).toBeInTheDocument();
  });

  it("FE-015: a single-status filter paginates on the server", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    seedClaims(gw, policy, 23, "REJECTED");
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    await screen.findByLabelText("Show");
    await ui.user.selectOptions(screen.getByLabelText("Show"), "REJECTED");
    expect(await screen.findByText(/Page 1 of 2 · 23 results/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(gw.log.some((l) => l.path.includes("status=REJECTED") && l.path.includes("page=2"))).toBe(true));
    expect(await screen.findByText(/Page 2 of 2/)).toBeInTheDocument();
  });

  it("FE-015: shows an error with retry when the claims service is down", async () => {
    const gw = createFakeGateway();
    gw.fail("GET", /^\/claims/, 502, "UPSTREAM_UNAVAILABLE", "The claims service is unavailable.", 2);
    renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });
    expect(await screen.findAllByText("The claims service is unavailable.")).not.toHaveLength(0);
  });
});

describe("admin claim detail", () => {
  const openDetail = async (gw: Awaited<ReturnType<typeof portfolio>>["gw"], id: string) => {
    const ui = renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${id}` });
    await screen.findByRole("heading", { level: 1 });
    return ui;
  };
  const decisionCard = () => within(screen.getByRole("heading", { name: "Decision" }).closest("section") as HTMLElement);

  it("FE-016: shows only the buttons that are valid for the claim's status", async () => {
    const { gw, submitted } = await portfolio();
    await openDetail(gw, submitted.id);
    expect(decisionCard().getByRole("button", { name: "Review" })).toBeInTheDocument();
    expect(decisionCard().queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(decisionCard().queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
  });

  it("FE-016: UNDER_REVIEW offers Approve and Reject only; APPROVED offers the payout; terminal states none", async () => {
    const { gw, review, approved, rejected } = await portfolio();
    const a = await openDetail(gw, review.id);
    expect(decisionCard().getByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(decisionCard().getByRole("button", { name: "Reject" })).toBeInTheDocument();
    expect(decisionCard().queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
    a.unmount();

    const b = await openDetail(gw, approved.id);
    expect(await decisionCard().findByRole("button", { name: "Disburse payout" })).toBeInTheDocument();
    expect(decisionCard().queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    b.unmount();

    await openDetail(gw, rejected.id);
    expect(decisionCard().getByText(/No actions available/)).toBeInTheDocument();
    expect(decisionCard().queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByText(/Not covered by the policy terms\./)).toBeInTheDocument();
  });

  it("FE-016: approving is capped by the max-payable hint, client-side", async () => {
    const { gw, review } = await portfolio(); // claimed 70,000, deductible 10,000 -> max payable 60,000
    const ui = await openDetail(gw, review.id);
    await ui.user.click(decisionCard().getByRole("button", { name: "Approve" }));
    expect(screen.getByText(/Maximum payable: ₹60,000/)).toBeInTheDocument();
    const amount = screen.getByLabelText("Approved amount (₹)");
    await ui.user.clear(amount);
    await ui.user.type(amount, "60001");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByText("Approved amount can be at most ₹60,000 for this claim.")).toBeInTheDocument();
    await ui.user.clear(amount);
    await ui.user.type(amount, "0");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByText("Enter a whole-rupee amount of at least ₹1.")).toBeInTheDocument();
    expect(gw.state.claims.find((c) => c.id === review.id)?.status).toBe("UNDER_REVIEW"); // nothing was sent
  });

  it("FE-016: approving with a valid amount creates the payout and moves the claim to APPROVED", async () => {
    const { gw, review } = await portfolio();
    const ui = await openDetail(gw, review.id);
    await ui.user.click(decisionCard().getByRole("button", { name: "Approve" }));
    const amount = screen.getByLabelText("Approved amount (₹)");
    await ui.user.clear(amount);
    await ui.user.type(amount, "55,000");
    await ui.user.type(screen.getByLabelText("Note (optional)"), "Approved after document check");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === review.id)).toMatchObject({ status: "APPROVED", approved_amount_inr: 55_000 }));
    expect(await decisionCard().findByRole("button", { name: "Disburse payout" })).toBeInTheDocument();
    expect(screen.getByText("Approved after document check")).toBeInTheDocument(); // in the history
  });

  it("FE-016: server 422 APPROVED_AMOUNT_EXCEEDS_LIMIT and 409 INVALID_STATE_TRANSITION are shown", async () => {
    const { gw, review } = await portfolio();
    gw.fail("POST", /\/approve$/, 422, "APPROVED_AMOUNT_EXCEEDS_LIMIT", "Approved amount exceeds the maximum payable of ₹60000.");
    gw.fail("POST", /\/approve$/, 409, "INVALID_STATE_TRANSITION", "A approved claim cannot be approved.");
    const ui = await openDetail(gw, review.id);
    await ui.user.click(decisionCard().getByRole("button", { name: "Approve" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Approved amount exceeds the maximum payable");
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("A approved claim cannot be approved."));
  });

  it("FE-016: rejecting needs a reason of at least 10 characters, then moves the claim to REJECTED", async () => {
    const { gw, review } = await portfolio();
    const ui = await openDetail(gw, review.id);
    await ui.user.click(decisionCard().getByRole("button", { name: "Reject" }));
    await ui.user.type(screen.getByLabelText("Rejection reason"), "too short");
    await ui.user.click(screen.getByRole("button", { name: "Confirm rejection" }));
    expect(await screen.findByText("Give a reason of at least 10 characters.")).toBeInTheDocument();
    expect(gw.state.claims.find((c) => c.id === review.id)?.status).toBe("UNDER_REVIEW");

    await ui.user.type(screen.getByLabelText("Rejection reason"), " - the damage is not covered");
    await ui.user.click(screen.getByRole("button", { name: "Confirm rejection" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === review.id)).toMatchObject({ status: "REJECTED", rejection_reason: "too short - the damage is not covered" }));
    expect(await decisionCard().findByText(/No actions available/)).toBeInTheDocument();
  });

  it("FE-016: when nothing is payable (deductible covers the claim) only Reject is possible", async () => {
    const { gw, alice } = await portfolio();
    const [claim] = seedClaims(gw, alice.policy, 1, "UNDER_REVIEW");
    claim.claimed_amount_inr = 8_000; // below the Rs 10,000 deductible
    await openDetail(gw, claim.id);
    expect(decisionCard().getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(decisionCard().getByRole("button", { name: "Reject" })).toBeEnabled();
    expect(decisionCard().getByText(/Nothing is payable on this claim/)).toBeInTheDocument();
  });

  it("FE-016: the full review -> approve -> disburse path ends with a PAID claim and posted ledger", async () => {
    const { gw, submitted } = await portfolio();
    const ui = await openDetail(gw, submitted.id);
    await ui.user.click(decisionCard().getByRole("button", { name: "Review" }));
    await ui.user.click(await decisionCard().findByRole("button", { name: "Approve" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await ui.user.click(await decisionCard().findByRole("button", { name: "Disburse payout" }));
    expect(screen.getByText(/Disburse ₹90,000 to the policyholder/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Confirm payout" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === submitted.id)?.status).toBe("PAID"));
    expect(await decisionCard().findByText(/No actions available/)).toBeInTheDocument();
    const payoutLedger = gw.state.ledger.filter((e) => e.ref_type === "PAYOUT");
    expect(payoutLedger.map((e) => `${e.account}:${e.direction}:${e.amount_inr}`).sort()).toEqual(["CASH:CREDIT:90000", "CLAIMS_EXPENSE:DEBIT:90000"]);
    // history ends with PAID, changed by SYSTEM
    expect(within(screen.getByRole("list", { name: "Status history" })).getAllByRole("listitem")[0]).toHaveTextContent("Paid");
  });

  it("FE-016: a failed claim sync after disbursing offers a retry that does not pay twice", async () => {
    const { gw, approved } = await portfolio();
    gw.flags.failClaimSyncOnce = true;
    const ui = await openDetail(gw, approved.id);
    await ui.user.click(await decisionCard().findByRole("button", { name: "Disburse payout" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm payout" }));
    expect(await screen.findAllByText(/could not be updated|couldn't be updated/)).not.toHaveLength(0);
    const retry = await decisionCard().findByRole("button", { name: "Retry payout sync" });
    await ui.user.click(retry);
    await ui.user.click(screen.getByRole("button", { name: "Confirm payout" }));
    await waitFor(() => expect(gw.state.claims.find((c) => c.id === approved.id)?.status).toBe("PAID"));
    expect(gw.state.ledger.filter((e) => e.ref_type === "PAYOUT")).toHaveLength(2); // one double-entry only
  });

  it("FE-016: shows the claim, its policy's underwriting risk and the history", async () => {
    const { gw, review } = await portfolio();
    await openDetail(gw, review.id);
    expect(await screen.findByText("Low · 33/100")).toBeInTheDocument();
    expect(screen.getByText("₹60,000")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Status history" })).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Back to queue" })).toHaveAttribute("href", "/admin/claims");
  });
});
