import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { formatDate, formatInr } from "../src/lib/format.ts";
import { activePolicy, approvedClaim, AUTO_INPUT, buyPolicy, HEALTH_INPUT, todayIso } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const rowOf = (target: string | RegExp | HTMLElement) =>
  within((target instanceof HTMLElement ? target : screen.getByText(target)).closest("tr") as HTMLElement);

describe("my policies", () => {
  it("FE-007: lists the client's policies with status badges, payment status and coverage dates", async () => {
    const gw = createFakeGateway();
    const { policy: active } = await activePolicy(gw, "alice");
    const { policy: pending } = await buyPolicy(gw, "alice", HEALTH_INPUT);
    await activePolicy(gw, "bob"); // not alice's
    renderApp({ gateway: gw, as: "alice", route: "/client/policies" });

    expect(await screen.findByRole("link", { name: active.policy_number })).toBeInTheDocument();
    expect(screen.queryAllByRole("link", { name: /^POL-/ })).toHaveLength(2);

    const a = rowOf(active.policy_number);
    expect(a.getByText("Auto insurance")).toBeInTheDocument();
    expect(a.getByText("₹5,00,000")).toBeInTheDocument();
    expect(a.getByText("₹6,000")).toBeInTheDocument();
    expect(a.getByText("Active")).toBeInTheDocument();
    expect(a.getByText("Paid")).toBeInTheDocument();
    expect(a.getByText(`${formatDate(active.start_date)} – ${formatDate(active.end_date)}`)).toBeInTheDocument();
    expect(active.start_date).toBe(todayIso(gw));

    const p = rowOf(pending.policy_number);
    expect(p.getByText("Pending payment")).toBeInTheDocument();
    expect(p.getByText("Open")).toBeInTheDocument();
    expect(p.getByText("Starts once paid")).toBeInTheDocument();
    expect(p.getByText("₹10,00,000")).toBeInTheDocument();
  });

  it("FE-007: filters by status through the API", async () => {
    const gw = createFakeGateway();
    const { policy: active } = await activePolicy(gw, "alice");
    const { policy: pending } = await buyPolicy(gw, "alice", HEALTH_INPUT);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/policies" });
    await screen.findByRole("link", { name: active.policy_number });
    await ui.user.selectOptions(screen.getByLabelText("Status"), "PENDING_PAYMENT");
    await waitFor(() => expect(screen.queryByRole("link", { name: active.policy_number })).not.toBeInTheDocument());
    expect(screen.getByRole("link", { name: pending.policy_number })).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("status=PENDING_PAYMENT"))).toBe(true);
  });

  it("FE-007: shows an empty state with a call to action when there are no policies", async () => {
    renderApp({ as: "bob", route: "/client/policies" });
    expect(await screen.findByText("No policies found")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Get a quote" }).length).toBeGreaterThan(0);
  });

  it("FE-007: the detail page shows cover, dates, payment and receipt link", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    expect(await screen.findByRole("heading", { name: policy.policy_number })).toBeInTheDocument();
    expect(screen.getByText("Low · 33/100")).toBeInTheDocument();
    expect(screen.getAllByText("₹5,00,000").length).toBeGreaterThan(0);
    expect(await screen.findByText(`INV-${policy.policy_number.slice(4)}`)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View receipt" })).toHaveAttribute("href", `/client/billing?receipt=${policy.invoice_id}`);
    expect(screen.getByRole("link", { name: "File a claim" }).closest("a")).toHaveAttribute("href", `/client/claims/new?policy=${policy.id}`);
  });

  it("FE-007: cancelling needs a confirmation; the reason is optional and sent to the API", async () => {
    const gw = createFakeGateway();
    const { policy } = await buyPolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    await ui.user.click(await screen.findByRole("button", { name: "Cancel policy" }));
    // nothing happens until the second click
    expect(gw.state.policies[0].status).toBe("PENDING_PAYMENT");
    expect(screen.getByText(/the unpaid invoice will be voided/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Keep policy" }));
    expect(screen.queryByRole("group", { name: "Confirm cancellation" })).not.toBeInTheDocument();

    await ui.user.click(screen.getByRole("button", { name: "Cancel policy" }));
    await ui.user.type(screen.getByLabelText("Reason (optional)"), "Bought by mistake");
    await ui.user.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await waitFor(() => expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0));
    expect(await screen.findByText("Bought by mistake")).toBeInTheDocument();
    expect(gw.state.policies[0]).toMatchObject({ status: "CANCELLED", cancel_reason: "Bought by mistake" });
    expect(gw.state.invoices[0].status).toBe("VOID");
    expect(screen.queryByRole("button", { name: "Cancel policy" })).not.toBeInTheDocument(); // terminal
  });

  it("FE-007: cancelling an active policy warns that no refund is issued and works without a reason", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    await ui.user.click(await screen.findByRole("button", { name: "Cancel policy" }));
    expect(screen.getByText(/no refund is issued/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await waitFor(() => expect(gw.state.policies[0].status).toBe("CANCELLED"));
    expect(gw.state.policies[0].cancel_reason).toBeNull();
  });

  it("FE-007: cancellation errors (409) are shown and the policy stays as it was", async () => {
    const gw = createFakeGateway();
    const { policy } = await buyPolicy(gw, "alice");
    gw.fail("POST", /\/cancel$/, 409, "INVOICE_ALREADY_PAID", "The invoice has been paid; the policy is being activated.");
    const ui = renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    await ui.user.click(await screen.findByRole("button", { name: "Cancel policy" }));
    await ui.user.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The invoice has been paid");
    expect(gw.state.policies[0].status).toBe("PENDING_PAYMENT");
  });

  it("FE-007: another client's policy is a not-found", async () => {
    const gw = createFakeGateway();
    const { policy } = await buyPolicy(gw, "bob");
    renderApp({ gateway: gw, as: "alice", route: `/client/policies/${policy.id}` });
    expect(await screen.findByRole("alert")).toHaveTextContent("Policy not found.");
  });
});

describe("client billing - invoices", () => {
  const openInvoiceSetup = async () => {
    const gw = createFakeGateway();
    const { policy } = await buyPolicy(gw, "alice");
    return { gw, policy, invoice: gw.state.invoices[0] };
  };

  it("FE-008: lists invoices with amount, due date and status; open ones offer Pay, paid ones a receipt", async () => {
    const gw = createFakeGateway();
    const { policy: paid } = await activePolicy(gw, "alice");
    const { policy: open } = await buyPolicy(gw, "alice", HEALTH_INPUT);
    renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    const paidInv = gw.state.invoices.find((i) => i.policy_id === paid.id)!;
    const openInv = gw.state.invoices.find((i) => i.policy_id === open.id)!;
    const paidRow = rowOf(await screen.findByText(paidInv.invoice_number));
    expect(paidRow.getByText("Paid")).toBeInTheDocument();
    expect(paidRow.getByRole("button", { name: `Receipt for ${paidInv.invoice_number}` })).toBeInTheDocument();
    const openRow = rowOf(openInv.invoice_number);
    expect(openRow.getByText("₹20,250")).toBeInTheDocument();
    expect(openRow.getByText(formatDate(openInv.due_date))).toBeInTheDocument();
    expect(openRow.getByRole("button", { name: `Pay ${openInv.invoice_number}` })).toBeInTheDocument();
    expect(openRow.getByRole("link", { name: open.policy_number })).toBeInTheDocument();
  });

  it("FE-008: the pay form and the receipt are scrolled into view when they open (they sit far from the button on a long list)", async () => {
    const scrolled = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrolled });
    try {
      const gw = createFakeGateway();
      const { policy: paid } = await activePolicy(gw, "alice");
      const { policy: open } = await buyPolicy(gw, "alice", HEALTH_INPUT);
      const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
      const paidInv = gw.state.invoices.find((i) => i.policy_id === paid.id)!;
      const openInv = gw.state.invoices.find((i) => i.policy_id === open.id)!;

      await ui.user.click(await screen.findByRole("button", { name: `Pay ${openInv.invoice_number}` }));
      expect(await screen.findByRole("button", { name: "Pay ₹20,250" })).toBeInTheDocument();
      expect(scrolled).toHaveBeenCalledTimes(1);

      await ui.user.click(screen.getByRole("button", { name: `Receipt for ${paidInv.invoice_number}` }));
      expect(await screen.findByRole("region", { name: "Receipt" })).toBeInTheDocument();
      expect(scrolled).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("FE-008: paying activates the policy, shows a receipt and refreshes the policy status everywhere", async () => {
    const { gw, policy, invoice } = await openInvoiceSetup();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/policies" });
    expect(await screen.findByText("Pending payment")).toBeInTheDocument(); // primes the policies cache with PENDING_PAYMENT

    await ui.user.click(screen.getByRole("link", { name: "Billing" }));
    await ui.user.click(await screen.findByRole("button", { name: `Pay ${invoice.invoice_number}` }));
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));

    expect(await screen.findByText(/Payment successful/)).toBeInTheDocument();
    const receipt = within(screen.getByRole("region", { name: "Receipt" }));
    expect(receipt.getByText(invoice.invoice_number)).toBeInTheDocument();
    expect(receipt.getByText("₹6,000")).toBeInTheDocument();
    expect(receipt.getByText(/^PAY-[0-9A-F]{8}$/)).toBeInTheDocument();
    expect(gw.state.policies[0].status).toBe("ACTIVE");
    expect(gw.state.ledger).toHaveLength(2); // double entry posted once

    await ui.user.click(screen.getByRole("link", { name: "Policies" }));
    const row = rowOf(await screen.findByRole("link", { name: policy.policy_number }));
    await waitFor(() => expect(row.getByText("Active")).toBeInTheDocument()); // cache was invalidated by the payment
    expect(screen.getByTestId("location")).toHaveTextContent("/client/policies");
  });

  it("FE-008: a declined card shows the server message, leaves the invoice open and allows another try", async () => {
    const { gw, invoice } = await openInvoiceSetup();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Pay ${invoice.invoice_number}` }));
    await ui.user.clear(screen.getByLabelText("Card token"));
    await ui.user.type(screen.getByLabelText("Card token"), "tok_declined");
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Payment declined");
    expect(alert).toHaveTextContent("Your card was declined.");
    expect(gw.state.invoices[0].status).toBe("OPEN");
    expect(gw.state.policies[0].status).toBe("PENDING_PAYMENT");

    await ui.user.clear(screen.getByLabelText("Card token"));
    await ui.user.type(screen.getByLabelText("Card token"), "tok_other_card");
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));
    expect(await screen.findByText(/Payment successful/)).toBeInTheDocument();
  });

  it("FE-008: validates the card token format before calling the API", async () => {
    const { gw, invoice } = await openInvoiceSetup();
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Pay ${invoice.invoice_number}` }));
    await ui.user.clear(screen.getByLabelText("Card token"));
    await ui.user.type(screen.getByLabelText("Card token"), "4242 4242 4242 4242");
    const before = gw.log.length;
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));
    expect(await screen.findByText(/Enter a card token like tok_visa_4242/)).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);
    expect(gw.state.payments).toHaveLength(0);
  });

  it("FE-008: when activation fails after payment (502) it explains and offers a retry that does not charge twice", async () => {
    const { gw, invoice } = await openInvoiceSetup();
    gw.flags.failActivationOnce = true;
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Pay ${invoice.invoice_number}` }));
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));

    expect(await screen.findByText(/Your payment was received; press “Retry activation”/)).toBeInTheDocument();
    expect(await screen.findByText("Paid · activation pending")).toBeInTheDocument();
    expect(gw.state.policies[0].status).toBe("PENDING_PAYMENT");

    await ui.user.click(screen.getByRole("button", { name: "Retry activation" }));
    expect(await screen.findByText(/Payment successful/)).toBeInTheDocument();
    expect(gw.state.policies[0].status).toBe("ACTIVE");
    expect(gw.state.payments.filter((p) => p.status === "SUCCEEDED")).toHaveLength(1); // one charge only
    expect(gw.state.ledger).toHaveLength(2);
  });

  it("FE-008: an invoice that is paid but not yet synced offers 'Retry activation' straight from the list", async () => {
    const { gw, invoice } = await openInvoiceSetup();
    gw.flags.failActivationOnce = true;
    await gw.as("alice").post(`/billing/invoices/${invoice.id}/pay`, { payment_method: { type: "CARD", token: "tok_x" } }).catch(() => undefined);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Retry activation for ${invoice.invoice_number}` }));
    expect(screen.getByText(/you won't be charged again/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Retry activation" }));
    expect(await screen.findByText(/Payment successful/)).toBeInTheDocument();
  });

  it("FE-008: server errors such as INVOICE_ALREADY_PAID are shown verbatim", async () => {
    const { gw, invoice } = await openInvoiceSetup();
    gw.fail("POST", /\/pay$/, 409, "INVOICE_ALREADY_PAID", "This invoice has already been paid.");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Pay ${invoice.invoice_number}` }));
    await ui.user.click(screen.getByRole("button", { name: "Pay ₹6,000" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This invoice has already been paid.");
  });

  it("FE-008: the receipt view opens from the list and from a deep link, only for paid invoices", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const inv = gw.state.invoices[0];
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("button", { name: `Receipt for ${inv.invoice_number}` }));
    const receipt = within(await screen.findByRole("region", { name: "Receipt" }));
    expect(receipt.getByText(inv.invoice_number)).toBeInTheDocument();
    expect(receipt.getByText(policy.policy_number)).toBeInTheDocument();
    expect(receipt.getByText(formatInr(inv.amount_inr))).toBeInTheDocument();
    ui.unmount();

    const open = await buyPolicy(gw, "alice", HEALTH_INPUT);
    const openInv = gw.state.invoices.find((i) => i.policy_id === open.policy.id)!;
    renderApp({ gateway: gw, as: "alice", route: `/client/billing?receipt=${openInv.id}` });
    expect(await screen.findByText(/No receipt yet/)).toBeInTheDocument();
  });
});

describe("client billing - payouts", () => {
  it("FE-009: lists the client's payouts with PENDING / PAID status", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await approvedClaim(gw, "alice", policy, 90_000);
    const other = await activePolicy(gw, "bob");
    await approvedClaim(gw, "bob", other.policy, 50_000); // not alice's

    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/billing?tab=payouts" });
    const payout = gw.state.payouts.find((p) => p.claim_id === claim.id)!;
    const row = rowOf(await screen.findByText(payout.payout_number));
    expect(row.getByText("₹90,000")).toBeInTheDocument();
    expect(row.getByText("Pending")).toBeInTheDocument();
    expect(row.getByRole("link", { name: claim.claim_number })).toHaveAttribute("href", `/client/claims/${claim.id}`);
    expect(screen.getAllByRole("row")).toHaveLength(2); // header + alice's one payout

    await gw.as("admin").post(`/billing/payouts/${payout.id}/disburse`);
    await ui.user.selectOptions(screen.getByLabelText("Status"), "PAID");
    await waitFor(() => expect(rowOf(payout.payout_number).getByText("Paid")).toBeInTheDocument());
  });

  it("FE-009: switching tabs works and an empty payout list is explained", async () => {
    const ui = renderApp({ as: "bob", route: "/client/billing" });
    await ui.user.click(await screen.findByRole("tab", { name: "Payouts" }));
    expect(await screen.findByText("No payouts yet")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Payouts" })).toHaveAttribute("aria-selected", "true");
    await ui.user.click(screen.getByRole("tab", { name: "Invoices" }));
    expect(await screen.findByText("No invoices")).toBeInTheDocument();
  });
});

// keep the shared vectors referenced so a rename in data.ts is caught here
void AUTO_INPUT;
