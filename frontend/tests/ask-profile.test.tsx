import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeGateway, type FakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const HOW_IT_WORKS = "Choose File a claim and describe what happened. A claims officer reviews every claim and you get a notification at each step.";

async function knowledge(gw: FakeGateway) {
  await gw.as("admin").post("/rag/documents", {
    doc_type: "POLICY_CLAUSE", title: "How to file a claim", policy_plan_id: null, version: 1, effective_date: "2026-01-01",
    visibility_role: "PUBLIC", owner_user_id: null, content: HOW_IT_WORKS,
  });
}

describe("ask bar", () => {
  it("FE-026: the header bar answers in a panel under it: the page does not change, Esc and outside clicks close it, 'Continue in Assistant' keeps the history", async () => {
    const gw = createFakeGateway();
    await knowledge(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/policies" });
    const header = await screen.findByRole("search", { name: "Ask a question" });
    const input = within(header).getByLabelText("Ask anything");

    // too short: nothing is sent
    await ui.user.type(input, "hi");
    await ui.user.click(within(header).getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Type at least 3 characters.");
    expect(gw.log.some((l) => l.path === "/rag/query")).toBe(false);

    await ui.user.clear(input);
    await ui.user.type(input, "How do I file a claim?{enter}");
    const panel = await screen.findByRole("region", { name: "Answer" });
    expect(await within(panel).findByTestId("answer")).toHaveTextContent("Choose File a claim and describe what happened.");
    expect(within(panel).getByText("How to file a claim", { selector: "span" })).toBeInTheDocument(); // the source
    expect(within(panel).getByText("How do I file a claim?")).toBeInTheDocument(); // what was asked
    expect(ui.location()).toBe("/client/policies"); // nothing navigated away
    expect(screen.getByRole("heading", { name: "My policies" })).toBeInTheDocument();
    expect(gw.log.filter((l) => l.path === "/rag/query")).toHaveLength(1);

    await ui.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Answer" })).not.toBeInTheDocument());

    await ui.user.type(input, "How long is a quote valid?{enter}");
    expect(await screen.findByRole("region", { name: "Answer" })).toBeInTheDocument();
    await ui.user.click(document.body); // a click outside closes it
    await waitFor(() => expect(screen.queryByRole("region", { name: "Answer" })).not.toBeInTheDocument());

    // the full conversation view shares the history and does not ask again
    await ui.user.type(input, "How do I file a claim?{enter}");
    await ui.user.click(await screen.findByRole("link", { name: "Continue in Assistant" }));
    expect(ui.location()).toBe("/client/assistant");
    expect(await screen.findAllByText("You asked")).toHaveLength(3);
    expect(gw.log.filter((l) => l.path === "/rag/query")).toHaveLength(3); // no extra request on arrival
  });

  it("FE-026: the dashboard bar answers in a card below it, keeps recent questions as chips, and its examples run in place", async () => {
    const gw = createFakeGateway();
    await knowledge(gw);
    const slow = gw.fetch;
    gw.fetch = async (input, init) => {
      if (String(input).includes("/rag/query")) await new Promise((r) => setTimeout(r, 150)); // lets us see the thinking state
      return slow(input, init);
    };
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client" });
    const hero = await screen.findByRole("search", { name: "Ask the assistant" });
    await ui.user.type(within(hero).getByLabelText("Ask anything about your cover, claims or payments"), "How do I file a claim?{enter}");
    expect(await screen.findByText(/Reading our documents/)).toBeInTheDocument(); // animated thinking state
    const card = await screen.findByRole("region", { name: "Answer" });
    expect(await within(card).findByTestId("answer")).toHaveTextContent("Choose File a claim");
    expect(ui.location()).toBe("/client");
    expect(screen.getAllByRole("region", { name: "Answer" })).toHaveLength(1); // only the bar that was used shows it

    await ui.user.click(within(card).getByRole("button", { name: "Dismiss answer" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Answer" })).not.toBeInTheDocument());
    const chips = screen.getAllByRole("button", { name: "How do I file a claim?" });
    expect(chips).toHaveLength(2); // the example under the bar and the "recent" chip
    await ui.user.click(chips[chips.length - 1]); // the recent chip asks again, in place
    expect(await screen.findByRole("region", { name: "Answer" })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
    await waitFor(() => expect(gw.log.filter((l) => l.path === "/rag/query")).toHaveLength(2)); // (the request is slowed on purpose)
  });

  it("FE-026: personal details are removed in the browser and the person is told; failures show in the panel; admins have no client bar", async () => {
    const gw = createFakeGateway();
    await knowledge(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client" });
    const hero = await screen.findByRole("search", { name: "Ask the assistant" });
    await ui.user.type(within(hero).getByLabelText("Ask anything about your cover, claims or payments"), "My PAN is ABCDE1234F and phone 9876543210. How do I file a claim?{enter}");
    const card = await screen.findByRole("region", { name: "Answer" });
    expect(await within(card).findByText(/we removed personal details from your question before answering: PAN, PHONE/)).toBeInTheDocument();
    expect(within(card).getByText(/My PAN is \[PAN\] and phone \[PHONE\]/)).toBeInTheDocument(); // the question shown is the redacted one
    expect(JSON.stringify(gw.log)).not.toMatch(/ABCDE1234F|9876543210/); // never sent
    expect(JSON.stringify(gw.state.audit)).not.toContain("ABCDE1234F");
    expect(screen.getByRole("main").textContent).not.toMatch(/ABCDE1234F|9876543210/);

    gw.fail("POST", /^\/rag\/query$/, 502, "UPSTREAM_UNAVAILABLE", "The assistant service is unavailable.");
    const header = screen.getByRole("search", { name: "Ask a question" });
    await ui.user.type(within(header).getByLabelText("Ask anything"), "How long is a quote valid?{enter}");
    const panel = await screen.findAllByRole("region", { name: "Answer" });
    expect(await within(panel.at(-1) as HTMLElement).findByRole("alert")).toHaveTextContent("The assistant service is unavailable.");
    ui.unmount();

    renderApp({ gateway: gw, as: "admin", route: "/admin" });
    await screen.findByRole("heading", { name: "Admin dashboard" });
    expect(screen.queryByRole("search", { name: "Ask a question" })).not.toBeInTheDocument();
  });

  it("FE-026: the / key focuses the header bar and the answer can be copied", async () => {
    const gw = createFakeGateway();
    await knowledge(gw);
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims" });
    const header = await screen.findByRole("search", { name: "Ask a question" });
    expect(within(header).getByLabelText("Ask anything")).not.toHaveFocus();
    await ui.user.keyboard("/");
    expect(within(header).getByLabelText("Ask anything")).toHaveFocus();
    await ui.user.keyboard("How do I file a claim?{enter}");
    const panel = await screen.findByRole("region", { name: "Answer" });
    await ui.user.click(await within(panel).findByRole("button", { name: "Copy answer" }));
    expect(await screen.findByText("Answer copied to the clipboard")).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toContain("Choose File a claim");
  });
});

const VALID = {
  full_name: "Bob Verma", date_of_birth: "1990-05-17", phone: "9876543210", email: "bob@example.com", pan: "ABCDE1234F",
  aadhaar_last4: "1234", address: { line1: "12 MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001" },
};
const field = (label: string) => screen.getByLabelText(label);
const main = () => within(screen.getByRole("main"));

async function fillProfile(ui: ReturnType<typeof renderApp>) {
  await ui.user.type(field("Full name"), VALID.full_name);
  fireEvent.change(field("Date of birth"), { target: { value: VALID.date_of_birth } });
  await ui.user.type(field("Mobile number"), VALID.phone);
  await ui.user.type(field("Email"), VALID.email);
  await ui.user.type(field("PAN (optional)"), "abcde1234f");
  await ui.user.type(field("Aadhaar, last 4 digits (optional)"), "1234");
  await ui.user.type(field("Address"), VALID.address.line1);
  await ui.user.type(field("City"), VALID.address.city);
  await ui.user.type(field("State"), VALID.address.state);
  await ui.user.type(field("PIN code"), VALID.address.pincode);
}

describe("client details", () => {
  it("FE-027: add details (validated), see them masked, reveal and hide, edit, and search within them", async () => {
    const gw = createFakeGateway();
    const ui = renderApp({ gateway: gw, as: "bob", route: "/client/profile" });
    expect(await screen.findByText("You haven't added your details yet")).toBeInTheDocument();
    expect(screen.getByText(/Your details are protected/)).toBeInTheDocument();

    // validation first: nothing is sent, and a full Aadhaar number is refused
    const before = gw.log.length;
    await ui.user.click(screen.getByRole("button", { name: "Save my details" }));
    expect(await screen.findByText("Enter your full name (2 to 100 characters).")).toBeInTheDocument();
    expect(screen.getByText("Enter a 10-digit mobile number starting with 6, 7, 8 or 9.")).toBeInTheDocument();
    await fillProfile(ui);
    await ui.user.clear(field("Aadhaar, last 4 digits (optional)"));
    await ui.user.type(field("Aadhaar, last 4 digits (optional)"), "123456789012");
    fireEvent.change(field("Date of birth"), { target: { value: "2015-01-01" } });
    await ui.user.click(screen.getByRole("button", { name: "Save my details" }));
    expect(await screen.findByText(/Enter only the last 4 digits of your Aadhaar/)).toBeInTheDocument();
    expect(screen.getByText("You must be between 18 and 99 years old.")).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "PUT")).toBe(false);

    // saved: the page shows MASKED values only
    await ui.user.clear(field("Aadhaar, last 4 digits (optional)"));
    await ui.user.type(field("Aadhaar, last 4 digits (optional)"), "1234");
    fireEvent.change(field("Date of birth"), { target: { value: VALID.date_of_birth } });
    await ui.user.click(screen.getByRole("button", { name: "Save my details" }));
    expect(await screen.findByText("Your details were saved.")).toBeInTheDocument();
    expect(await main().findByText("B** V****")).toBeInTheDocument();
    for (const masked of ["1990-**-**", "******3210", "b***@example.com", "ABCDE****F", "XXXX XXXX 1234", "12 ***, Bengaluru, Karnataka 560***"]) {
      expect(screen.getByText(masked)).toBeInTheDocument();
    }
    for (const secret of ["9876543210", "bob@example.com", "ABCDE1234F", "12 MG Road", "560001"]) expect(screen.getByRole("main").textContent).not.toContain(secret);
    expect(gw.state.audit.some((e) => e.event_type === "PROFILE_CREATED")).toBe(true);

    // reveal shows the real values, hide masks them again; the reveal is audited without values
    await ui.user.click(screen.getByRole("button", { name: "Reveal details" }));
    expect(await main().findByText("Bob Verma")).toBeInTheDocument();
    expect(main().getByText("9876543210")).toBeInTheDocument();
    expect(main().getByText("ABCDE1234F")).toBeInTheDocument();
    expect(main().getByText("XXXX XXXX 1234")).toBeInTheDocument();
    expect(screen.getByText(/recorded in your audit trail/)).toBeInTheDocument();
    const revealEvent = gw.state.audit.find((e) => e.event_type === "PROFILE_REVEALED")!;
    expect(JSON.stringify(revealEvent)).not.toContain("9876543210");
    await ui.user.click(screen.getByRole("button", { name: "Hide details" }));
    expect(await screen.findByText("******3210")).toBeInTheDocument();
    expect(screen.getByRole("main").textContent).not.toContain("9876543210");

    // search within my details: masked results
    await ui.user.type(screen.getByLabelText("Search my details"), "bengal");
    await ui.user.click(screen.getByRole("button", { name: "Search" }));
    const matches = within(await screen.findByRole("list", { name: "Matches" }));
    expect(matches.getByText("Address")).toBeInTheDocument();
    expect(matches.getByText("12 ***, Bengaluru, Karnataka 560***")).toBeInTheDocument();
    await ui.user.clear(screen.getByLabelText("Search my details"));
    await ui.user.type(screen.getByLabelText("Search my details"), "zzzz");
    await ui.user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/Nothing in your details matches “zzzz”/)).toBeInTheDocument();

    // edit: the form is filled with the real values, and saving returns to the masked view
    await ui.user.click(screen.getByRole("button", { name: "Edit details" }));
    expect(await screen.findByLabelText("Full name")).toHaveValue("Bob Verma");
    expect(field("Mobile number")).toHaveValue("9876543210");
    await ui.user.clear(field("City"));
    await ui.user.type(field("City"), "Mysuru");
    await ui.user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("12 ***, Mysuru, Karnataka 560***")).toBeInTheDocument();
    expect(gw.state.audit.some((e) => e.event_type === "PROFILE_UPDATED")).toBe(true);
    expect(screen.getByRole("main").textContent).not.toContain("9876543210");
  });

  it("FE-027: one client never sees another's details, and admins cannot open the page", async () => {
    const gw = createFakeGateway();
    await gw.as("alice").put("/profile", VALID);
    const bob = renderApp({ gateway: gw, as: "bob", route: "/client/profile" });
    expect(await screen.findByText("You haven't added your details yet")).toBeInTheDocument();
    bob.unmount();
    const admin = renderApp({ gateway: gw, as: "admin", route: "/client/profile" });
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(admin.location()).toBe("/admin");
  });
});

describe("admin customer lookup", () => {
  it("FE-028: looks a customer up by exactly one of email, phone or PAN and only ever shows masked details", async () => {
    const gw = createFakeGateway();
    await gw.as("alice").put("/profile", { ...VALID, full_name: "Alice Sharma", email: "alice@example.com" });
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/customers" });
    await screen.findByRole("heading", { name: "Customers" });

    // validation first
    const before = gw.log.length;
    await ui.user.type(screen.getByLabelText("Email"), "not-an-email");
    await ui.user.click(screen.getByRole("button", { name: "Look up" }));
    expect(await screen.findByText("Enter a full email address.")).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.path.startsWith("/profile/customers"))).toBe(false);

    await ui.user.clear(screen.getByLabelText("Email"));
    await ui.user.type(screen.getByLabelText("Email"), "  Alice@Example.COM ");
    await ui.user.click(screen.getByRole("button", { name: "Look up" }));
    const row = within((await screen.findByText("A**** S*****")).closest("tr") as HTMLElement);
    expect(row.getByText("a***@example.com")).toBeInTheDocument();
    expect(row.getByText("******3210")).toBeInTheDocument();
    expect(gw.log.some((l) => l.path === "/profile/customers?email=alice%40example.com")).toBe(true); // normalised before sending
    for (const secret of ["Alice Sharma", "alice@example.com", "9876543210"]) expect(document.body.textContent).not.toContain(secret);
    expect(screen.getByText(/Details are masked/)).toBeInTheDocument();

    await ui.user.selectOptions(screen.getByLabelText("Look up by"), "phone");
    await ui.user.clear(screen.getByLabelText("Mobile number"));
    await ui.user.type(screen.getByLabelText("Mobile number"), "+91 98765 43210");
    await ui.user.click(screen.getByRole("button", { name: "Look up" }));
    await waitFor(() => expect(gw.log.some((l) => l.path === "/profile/customers?phone=9876543210")).toBe(true));
    expect(await screen.findByText("A**** S*****")).toBeInTheDocument();

    await ui.user.selectOptions(screen.getByLabelText("Look up by"), "pan");
    await ui.user.clear(screen.getByLabelText("PAN"));
    await ui.user.type(screen.getByLabelText("PAN"), "zzzzz9999z");
    await ui.user.click(screen.getByRole("button", { name: "Look up" }));
    expect(await screen.findByText("No customer found")).toBeInTheDocument();
    expect(gw.state.audit.filter((e) => e.event_type === "PROFILE_LOOKUP").map((e) => e.data)).toEqual([
      { by: "email", found: true }, { by: "phone", found: true }, { by: "pan", found: false },
    ]); // the lookups are audited without the searched values
  });

  it("FE-028: a CLIENT cannot open the customer lookup", async () => {
    const ui = renderApp({ as: "alice", route: "/admin/customers" });
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
  });
});
