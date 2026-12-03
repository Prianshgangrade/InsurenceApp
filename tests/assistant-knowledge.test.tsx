import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeGateway, type FakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const WORDING = "# Auto wording\n\nYou must report an incident within 15 days. A claims officer reviews every claim.";
const SOP = "# Claims SOP\n\nEscalate to a senior officer when the incident happened within 7 days of the policy start date.";

async function addDoc(gw: FakeGateway, over: Record<string, unknown> = {}) {
  return gw.as("admin").post<{ id: string; doc_id: string }>("/rag/documents", {
    doc_type: "POLICY_CLAUSE", title: "Auto wording", policy_plan_id: null, version: 1, effective_date: "2026-01-01",
    visibility_role: "PUBLIC", owner_user_id: null, content: WORDING, ...over,
  });
}
async function ask(ui: ReturnType<typeof renderApp>, question: string) {
  const box = await screen.findByLabelText("Your question");
  await ui.user.clear(box);
  await ui.user.type(box, question);
  await ui.user.click(within(screen.getByRole("main")).getByRole("button", { name: "Ask" }));
}

describe("assistant", () => {
  it("FE-021: answers with sources, escalates what it cannot answer, scopes by role, validates and shows server errors", async () => {
    const gw = createFakeGateway();
    await addDoc(gw);
    await addDoc(gw, { title: "Claims SOP", doc_type: "CLAIM_SOP", visibility_role: "ADMIN", content: SOP });
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/assistant" });

    // answered: the answer text, its confidence, and the source it came from
    await ask(ui, "How many days do I have to report an incident?");
    expect(await screen.findByTestId("answer")).toHaveTextContent("You must report an incident within 15 days.");
    expect(screen.getByText("Confidence 0.874")).toBeInTheDocument();
    const sources = within(screen.getByRole("list", { name: "Sources" }));
    expect(sources.getByText("Auto wording")).toBeInTheDocument();
    expect(sources.getByText("v1")).toBeInTheDocument();
    expect(gw.state.audit.filter((e) => e.event_type === "RAG_QUERY_ANSWERED")).toHaveLength(1);

    // escalated: off-topic, and an ADMIN-only document the client may not see
    await ask(ui, "What is the capital of France?");
    expect(await screen.findByText("Escalated to a claims officer")).toBeInTheDocument();
    expect(screen.getByText(/couldn't find a confident answer/)).toBeInTheDocument();
    await ask(ui, "When should I escalate to a senior reviewer?");
    await waitFor(() => expect(screen.getAllByText("Escalated to a claims officer")).toHaveLength(2));
    expect(screen.queryByText(/senior officer when/)).not.toBeInTheDocument(); // the SOP never reached the client

    // validation happens before anything is sent
    const before = gw.log.length;
    await ask(ui, "hi");
    expect(await screen.findByText("Ask a question of at least 3 characters.")).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);

    // a server error is shown
    gw.fail("POST", /^\/rag\/query$/, 502, "UPSTREAM_UNAVAILABLE", "rag service is unavailable");
    await ask(ui, "How many days do I have to report an incident?");
    expect(await screen.findByRole("alert")).toHaveTextContent("rag service is unavailable");
    ui.unmount();

    // an ADMIN sees every document through the same page
    const admin = renderApp({ gateway: gw, as: "admin", route: "/admin/assistant" });
    await ask(admin, "When should I escalate to a senior reviewer?");
    expect(await screen.findByTestId("answer")).toHaveTextContent("senior officer");
  });

  it("FE-021: says so when there are no documents at all, and the plan filter is sent", async () => {
    const gw = createFakeGateway();
    const ui = renderApp({ gateway: gw, as: "bob", route: "/client/assistant" });
    await ui.user.selectOptions(await screen.findByLabelText("About"), "AUTO");
    await ask(ui, "How many days do I have to report an incident?");
    expect(await screen.findByText(/no documents available for you/)).toBeInTheDocument();
    expect(gw.log.some((l) => l.method === "POST" && l.path === "/rag/query")).toBe(true);
  });
});

describe("knowledge base", () => {
  it("FE-022: lists documents, adds a document and a new version, validates, shows server 422 on the fields", async () => {
    const gw = createFakeGateway();
    const first = await addDoc(gw);
    const ui = renderApp({ gateway: gw, as: "admin", route: "/admin/knowledge" });
    const row = within((await screen.findByText("Auto wording")).closest("tr") as HTMLElement);
    expect(row.getByText("v1")).toBeInTheDocument();
    expect(row.getByText("Public")).toBeInTheDocument();
    expect(row.getByText("All plans")).toBeInTheDocument();

    // client-side validation: nothing is sent
    await ui.user.click(screen.getByRole("button", { name: "Add document" }));
    const before = gw.log.length;
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText("Give a title of 1 to 200 characters.")).toBeInTheDocument();
    expect(screen.getByText("Choose the date the document comes into force.")).toBeInTheDocument();
    expect(screen.getByText("Add at least 20 characters of text, or name a file in storage.")).toBeInTheDocument();
    expect(gw.log.slice(before).some((l) => l.method === "POST")).toBe(false);

    // an owner-only document needs an owner
    await ui.user.selectOptions(screen.getByLabelText("Who can read it"), "OWNER");
    await ui.user.type(screen.getByLabelText("Title"), "Alice narrative");
    fireEvent.change(screen.getByLabelText("In force from"), { target: { value: "2026-11-02" } });
    await ui.user.type(screen.getByLabelText("Content (plain text or Markdown)"), "# Incident\n\nMy car was hit from behind at a red light.");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText("An owner-only document needs the owner's user id (UUID).")).toBeInTheDocument();
    await ui.user.type(screen.getByLabelText("Owner (user id)"), gw.user("alice").id);
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText(/“Alice narrative” v1 was indexed as 1 chunk\./)).toBeInTheDocument();
    expect(gw.state.ragDocs.map((d) => [d.title, d.visibility_role, d.owner_user_id])).toContainEqual(["Alice narrative", "OWNER", gw.user("alice").id]);
    await ui.user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Alice narrative")).toBeInTheDocument(); // list refreshed

    // a file already in Azure Blob Storage is ingested by name (no text needed); a missing blob is shown on its field
    await ui.user.click(screen.getByRole("button", { name: "Add document" }));
    await ui.user.type(screen.getByLabelText("Title"), "Policy PDF");
    fireEvent.change(screen.getByLabelText("In force from"), { target: { value: "2026-01-01" } });
    await ui.user.type(screen.getByLabelText("Content (plain text or Markdown)"), "Some pasted text that is long enough.");
    await ui.user.type(screen.getByLabelText("Blob name (file already in Azure Blob Storage)"), "uploads/policy.pdf");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText("Use either the text or a blob name, not both.")).toBeInTheDocument();
    await ui.user.clear(screen.getByLabelText("Content (plain text or Markdown)"));
    await ui.user.clear(screen.getByLabelText("Blob name (file already in Azure Blob Storage)"));
    await ui.user.type(screen.getByLabelText("Blob name (file already in Azure Blob Storage)"), "uploads/missing.pdf");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Blob name (file already in Azure Blob Storage)")).toHaveAccessibleDescription("not found in the blob container"),
    );
    await ui.user.clear(screen.getByLabelText("Blob name (file already in Azure Blob Storage)"));
    await ui.user.type(screen.getByLabelText("Blob name (file already in Azure Blob Storage)"), "uploads/policy.pdf");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText(/“Policy PDF” v1 was indexed/)).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("uploads/policy.pdf")).toBeInTheDocument(); // the Source column
    expect(screen.getByText(`documents/${first.doc_id}/v1.md`)).toBeInTheDocument(); // inline documents are stored as blobs too

    // new version of an existing document: pre-filled, and the server rejects a version that is not higher
    await ui.user.click(screen.getByRole("button", { name: "New version of Auto wording" }));
    expect(screen.getByLabelText("Title")).toHaveValue("Auto wording");
    expect(screen.getByLabelText("Version")).toHaveValue("2");
    expect(screen.getByLabelText("Document id (only for a new version)")).toHaveValue(first.doc_id);
    fireEvent.change(screen.getByLabelText("In force from"), { target: { value: "2026-06-01" } });
    await ui.user.type(screen.getByLabelText("Content (plain text or Markdown)"), "# Auto wording\n\nYou must report an incident within 7 days.");
    await ui.user.clear(screen.getByLabelText("Version"));
    await ui.user.type(screen.getByLabelText("Version"), "1");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    await waitFor(() => expect(screen.getByLabelText("Version")).toHaveAccessibleDescription("must be greater than the stored version 1"));
    await ui.user.clear(screen.getByLabelText("Version"));
    await ui.user.type(screen.getByLabelText("Version"), "2");
    await ui.user.click(screen.getByRole("button", { name: "Add to knowledge base" }));
    expect(await screen.findByText(/“Auto wording” v2 was indexed/)).toBeInTheDocument();

    // filters go through the API
    await ui.user.click(screen.getByRole("button", { name: "Done" }));
    await ui.user.selectOptions(screen.getByLabelText("Type"), "CLAIM_SOP");
    expect(await screen.findByText("No documents yet")).toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("doc_type=CLAIM_SOP"))).toBe(true);
  });

  it("FE-022: a CLIENT cannot open the knowledge page", async () => {
    const ui = renderApp({ as: "alice", route: "/admin/knowledge" });
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
  });
});
