import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { pdfFile, submissionWithDocuments } from "./support/claimFlow.ts";
import { activePolicy, submitClaim } from "./support/data.ts";
import { createFakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

describe("claim page: submitted documents", () => {
  it("FE-035: lists the documents filed with the claim and what the check said about each, read-only and without any verdict", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const submission = await submissionWithDocuments(gw, "alice", policy.id, [
      { label: "Photo ID", file: pdfFile("blurry-id.pdf") },
      { label: "Repair estimate", file: pdfFile("garage-estimate.pdf") },
    ]);
    const claim = await submitClaim(gw, "alice", policy, { submission_id: submission.id });
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });

    const card = within((await screen.findByRole("heading", { name: "Documents" })).closest("section") as HTMLElement);
    const list = await card.findByRole("list", { name: "Submitted documents" });
    const items = Array.from(list.children) as HTMLElement[]; // the documents (their issues are nested lists)
    expect(items).toHaveLength(2);
    const photoId = within(items.find((li) => li.textContent?.includes("Photo ID")) as HTMLElement);
    expect(photoId.getByText(/blurry-id\.pdf/)).toBeInTheDocument();
    expect(photoId.getByText("Needs attention")).toBeInTheDocument();
    expect(photoId.getByText(/too blurry to read/)).toBeInTheDocument();
    const estimate = within(items.find((li) => li.textContent?.includes("Repair estimate")) as HTMLElement);
    expect(estimate.getByText("Accepted")).toBeInTheDocument();
    expect(card.queryByRole("button")).not.toBeInTheDocument(); // read-only

    // the model's recommendation is for the admin: nothing of it is asked for or shown here
    expect(screen.queryByRole("heading", { name: "Assessment" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Recommendation only|eligib/i)).not.toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("/rag/claim-assessments"))).toBe(false);
  });

  it("FE-035: a claim filed without documents has no documents card", async () => {
    const gw = createFakeGateway();
    const { policy } = await activePolicy(gw, "alice");
    const claim = await submitClaim(gw, "alice", policy);
    renderApp({ gateway: gw, as: "alice", route: `/client/claims/${claim.id}` });
    expect(await screen.findByRole("heading", { name: claim.claim_number })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Documents" })).not.toBeInTheDocument();
    expect(gw.log.some((l) => l.path.includes("/rag/claim-submissions"))).toBe(false);
  });
});
