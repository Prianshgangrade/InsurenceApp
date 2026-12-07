import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  ACCIDENT_LABELS,
  continueToDocuments,
  continueToReview,
  fillClaimForm,
  pdfFile,
  uploadDocument,
} from "./support/claimFlow.ts";
import { activePolicy } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const slotOf = (label: string) => within(screen.getByLabelText(`Upload ${label}`).closest("li") as HTMLElement);
const FORM = { type: "ACCIDENT", description: "Rear-ended at a signal, bumper cracked.", amount: "1,00,000" };

describe("file a claim with documents", () => {
  it("FE-034: details -> documents -> review -> submit; a flagged document is replaced; the claim is linked to its documents; no verdict is shown", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await fillClaimForm(ui, gw, { policy: policy.id, ...FORM });
    await continueToDocuments(ui);

    // the checklist comes from the policy's wording (via Rag): one slot per required document, nothing uploaded yet
    expect(await screen.findByText("0 of 5 documents uploaded")).toBeInTheDocument();
    expect(screen.getByText(/Auto Insurance - Policy Wording, version 2/)).toBeInTheDocument();
    for (const label of ACCIDENT_LABELS) expect(screen.getByLabelText(`Upload ${label}`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue to review" })).toBeDisabled();

    // a blurry file is analysed and flagged, but counts as uploaded
    await uploadDocument(ui, "Photo ID", pdfFile("blurry-id.pdf"));
    await waitFor(() => expect(slotOf("Photo ID").getByText("Needs attention")).toBeInTheDocument());
    expect(slotOf("Photo ID").getByText(/too blurry to read/)).toBeInTheDocument();
    expect(await screen.findByText("1 of 5 documents uploaded")).toBeInTheDocument();
    for (const label of ACCIDENT_LABELS.slice(1)) await uploadDocument(ui, label, pdfFile(`${label.replace(/\W+/g, "-").toLowerCase()}.pdf`));
    expect(await screen.findByText("5 of 5 documents uploaded")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue to review" })).toBeEnabled();

    // replace the flagged document with a clear one
    await uploadDocument(ui, "Photo ID", pdfFile("photo-id.pdf"));
    await waitFor(() => expect(slotOf("Photo ID").getByText("Accepted")).toBeInTheDocument());
    expect(slotOf("Photo ID").queryByText(/too blurry/)).not.toBeInTheDocument();
    expect(slotOf("Photo ID").getByText("Photo ID looks valid.")).toBeInTheDocument();
    expect(gw.state.submissions).toHaveLength(1);

    // the upload is the file itself (raw bytes), not JSON
    const stored = gw.state.submissions[0].files["photo-id"];
    expect(Array.from(stored.bytes.slice(0, 5))).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(stored.contentType).toBe("application/pdf");
    expect(gw.log.some((l) => l.method === "PUT" && l.path.includes("/documents/photo-id?filename=photo-id.pdf"))).toBe(true);

    await continueToReview(ui);
    expect(await screen.findByRole("heading", { name: "Review your claim" })).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Documents to submit" })).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByText("A claims officer makes the final decision on every claim. You'll be notified at each step.")).toBeInTheDocument();
    expect(screen.queryByText(/eligib/i)).not.toBeInTheDocument(); // the client never sees a verdict

    await ui.user.click(screen.getByRole("button", { name: "Submit claim" }));
    await waitFor(() => expect(ui.location()).toMatch(/^\/client\/claims\/[0-9a-f-]{36}$/));
    const [claim] = gw.state.claims;
    expect(claim.submission_id).toBe(gw.state.submissions[0].id);
    expect(gw.state.submissions[0]).toMatchObject({ status: "USED", claim_id: claim.id });
    expect(await screen.findByRole("heading", { name: "Documents" })).toBeInTheDocument();
    expect(screen.queryByText(/eligib/i)).not.toBeInTheDocument();
  });

  it("FE-034: unsupported or oversized files are refused before upload; a failed upload shows on its slot and can be retried", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await fillClaimForm(ui, gw, { policy: policy.id, ...FORM });
    await continueToDocuments(ui);
    await screen.findByText("0 of 5 documents uploaded");
    const puts = () => gw.log.filter((l) => l.method === "PUT").length;

    // the file picker's own `accept` filter is bypassed here (drag and drop has none)
    const dropper = userEvent.setup({ applyAccept: false });
    const input = screen.getByLabelText("Upload Photo ID");
    await dropper.upload(input, new File(["hello"], "notes.txt", { type: "text/plain" }));
    expect(await slotOf("Photo ID").findByRole("alert")).toHaveTextContent("Upload a PDF, JPG or PNG file.");
    await dropper.upload(input, new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.pdf", { type: "application/pdf" }));
    expect(await slotOf("Photo ID").findByRole("alert")).toHaveTextContent("larger than 5 MB");
    expect(puts()).toBe(0);

    gw.fail("PUT", /\/documents\//, 502, "UPSTREAM_UNAVAILABLE", "Storage is unavailable right now.");
    await uploadDocument(ui, "Photo ID", pdfFile("photo-id.pdf"));
    expect(await slotOf("Photo ID").findByRole("alert")).toHaveTextContent("Storage is unavailable right now.");
    await uploadDocument(ui, "Photo ID", pdfFile("photo-id.pdf"));
    expect(await slotOf("Photo ID").findByText("Accepted")).toBeInTheDocument();
    expect(slotOf("Photo ID").queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue to review" })).toBeDisabled(); // 4 documents still missing
  });

  it("FE-034: going back keeps the files for the same claim, but a different policy gets a new submission and checklist", async () => {
    const gw = createFakeGateway();
    const first = await activePolicy(gw, "alice");
    const second = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await fillClaimForm(ui, gw, { policy: first.policy.id, ...FORM });
    await continueToDocuments(ui);
    await uploadDocument(ui, "Photo ID", pdfFile("photo-id.pdf"));
    await screen.findByText("1 of 5 documents uploaded");

    // same policy, type and date: the submission (and the file) is kept
    await ui.user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText("What happened?")).toHaveValue(FORM.description);
    await continueToDocuments(ui);
    expect(await screen.findByText("1 of 5 documents uploaded")).toBeInTheDocument();
    expect(gw.state.submissions).toHaveLength(1);

    // another policy: a fresh submission, nothing carried over
    await ui.user.click(screen.getByRole("button", { name: "Back" }));
    await ui.user.selectOptions(screen.getByLabelText("Policy"), second.policy.id);
    await continueToDocuments(ui);
    expect(await screen.findByText("0 of 5 documents uploaded")).toBeInTheDocument();
    expect(gw.state.submissions).toHaveLength(2);
    expect(gw.state.submissions[1]).toMatchObject({ policy_id: second.policy.id, documents: [] });

    // another claim type: the checklist changes with it
    await ui.user.click(screen.getByRole("button", { name: "Back" }));
    await ui.user.selectOptions(screen.getByLabelText("Claim type"), "THEFT");
    await continueToDocuments(ui);
    expect(await screen.findByText("0 of 3 documents uploaded")).toBeInTheDocument();
    expect(screen.getByLabelText("Upload FIR copy")).toBeInTheDocument();
    expect(gw.state.submissions).toHaveLength(3);
  });

  it("FE-034: when the policy's terms list no documents the client can continue and no submission is attached", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const ui = renderApp({ gateway: gw, as: "alice", route: "/client/claims/new" });
    await fillClaimForm(ui, gw, { policy: policy.id, type: "OTHER", description: "Something odd happened to the car.", amount: "20000" });
    await continueToDocuments(ui); // AUTO + OTHER: the fake wording has no documents section for it
    expect(await screen.findByText("The terms of your policy don't list required documents. You can file your claim and an officer will review it.")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    await continueToReview(ui);
    expect(await screen.findByText("No documents were requested for this claim.")).toBeInTheDocument();
    await ui.user.click(screen.getByRole("button", { name: "Submit claim" }));
    await waitFor(() => expect(gw.state.claims).toHaveLength(1));
    expect(gw.state.claims[0].submission_id).toBeNull();
    expect(gw.state.submissions[0].status).toBe("OPEN");
  });
});
