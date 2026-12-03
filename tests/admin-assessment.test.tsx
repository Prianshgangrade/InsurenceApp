import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCIDENT_LABELS, jpegFile, pdfFile, submissionWithDocuments } from "./support/claimFlow.ts";
import { activePolicy, submitClaim } from "./support/data.ts";
import { createFakeGateway, type FakeGateway } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

const card = () => within(screen.getByRole("heading", { name: "Assessment" }).closest("section") as HTMLElement);
const assessmentGets = (gw: FakeGateway) => gw.log.filter((l) => l.method === "GET" && l.path.includes("/rag/claim-assessments")).length;
const fileName = (label: string) => `${label.replace(/\W+/g, "-").toLowerCase()}.pdf`;

/** A client's claim with its documents (all of them unless `labels` says otherwise), filed through the gateway's own rules. */
async function filed(
  gw: FakeGateway,
  options: { labels?: string[]; files?: Record<string, File>; description?: string } = {},
) {
  const { policy } = await activePolicy(gw, "alice");
  const uploads = (options.labels ?? ACCIDENT_LABELS).map((label) => ({ label, file: options.files?.[label] ?? pdfFile(fileName(label)) }));
  const submission = await submissionWithDocuments(gw, "alice", policy.id, uploads);
  const claim = await submitClaim(gw, "alice", policy, {
    submission_id: submission.id,
    claimed_amount_inr: 100_000,
    ...(options.description ? { description: options.description } : {}),
  });
  return { policy, submission, claim };
}

afterEach(() => {
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

describe("admin claim page: the assessment", () => {
  it("FE-036: none yet -> run -> in progress -> a recommendation with clauses, findings and warnings; nothing is decided for the admin; files can be viewed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const created: Blob[] = [];
    const revoked: string[] = [];
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: (b: Blob) => (created.push(b), `blob:${created.length}`) });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: (u: string) => revoked.push(u) });
    const gw = createFakeGateway();
    gw.flags.autoAssess = false; // start from "no assessment yet"
    const { claim } = await filed(gw, { files: { "Photos of the damage": jpegFile("damage.jpg") } });
    const ui = renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${claim.id}` });

    expect(await screen.findByText("No assessment yet.")).toBeInTheDocument();
    await ui.user.click(card().getByRole("button", { name: "Run assessment" }));
    expect(await card().findByText("Assessment in progress…")).toBeInTheDocument();
    expect(gw.log.some((l) => l.method === "POST" && l.path === `/claims/${claim.id}/assessment` && l.status === 202)).toBe(true);

    await vi.advanceTimersByTimeAsync(3_200); // the card polls every 3 s while it is RUNNING
    expect(await card().findByText("Eligible")).toBeInTheDocument();
    expect(card().getByText("Recommendation only — you decide")).toBeInTheDocument();
    expect(card().getByText("The claim looks covered by the policy terms.")).toBeInTheDocument();
    expect(card().getByText("The incident is the kind of loss the policy covers.")).toBeInTheDocument();
    expect(card().getByText("Auto Insurance - Policy Wording v2 · 1. Cover")).toBeInTheDocument(); // the cited clause
    expect(card().getByText("Claimed ₹1,00,000, but the documents support ₹60,000.")).toBeInTheDocument(); // warning only
    expect(card().getByText("₹90,000")).toBeInTheDocument(); // max payable: the formula, not the model
    expect(card().getByText(/If you approve, the most payable is/)).toBeInTheDocument();
    expect(card().getByText(/Auto Insurance - Policy Wording · version 2 · as of/)).toBeInTheDocument();
    expect(card().getByText(/Assessed by an AI model/)).toBeInTheDocument();
    const rows = within(card().getByRole("table", { name: "Document findings" })).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(5);
    expect(within(rows[0]).getByText("Photo ID")).toBeInTheDocument();
    expect(within(rows[0]).getByText("Photo ID looks valid.")).toBeInTheDocument();

    // the recommendation decides nothing: the claim is untouched and the admin's own controls are still there
    expect(gw.state.claims[0].status).toBe("SUBMITTED");
    expect(gw.log.some((l) => l.method === "POST" && /\/(review|approve|reject)$/.test(l.path))).toBe(false);
    expect(screen.getByRole("button", { name: "Review" })).toBeInTheDocument();
    const polls = assessmentGets(gw);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(assessmentGets(gw)).toBe(polls); // polling stopped once READY

    // view a PDF and an image: fetched with the admin's token, shown in a dialog, object URLs revoked on close
    await ui.user.click(card().getByRole("button", { name: "View file for Photo ID" }));
    const pdfDialog = await screen.findByRole("dialog", { name: "Document: Photo ID" });
    expect(await within(pdfDialog).findByTitle("Photo ID")).toHaveAttribute("src", "blob:1");
    expect(created[0].type).toBe("application/pdf");
    await ui.user.click(within(pdfDialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(revoked).toContain("blob:1");
    await ui.user.click(card().getByRole("button", { name: "View file for Photos of the damage" }));
    const imgDialog = await screen.findByRole("dialog", { name: "Document: Photos of the damage" });
    expect(await within(imgDialog).findByRole("img", { name: "Photos of the damage" })).toHaveAttribute("src", "blob:2");
    expect(gw.log.some((l) => l.method === "GET" && l.path.endsWith("/documents/photos-of-the-damage/file") && l.auth?.startsWith("Bearer "))).toBe(true);
    await ui.user.click(within(imgDialog).getByRole("button", { name: "Close" }));

    // run it again
    await ui.user.click(card().getByRole("button", { name: "Run assessment again" }));
    expect(await card().findByText("Assessment in progress…")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(3_200);
    expect(await card().findByText("Eligible")).toBeInTheDocument();
    expect(gw.log.filter((l) => l.method === "POST" && l.path === `/claims/${claim.id}/assessment`)).toHaveLength(2);
  });

  it("FE-036: a failed assessment says so and can be run again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const gw = createFakeGateway();
    gw.flags.failAssessmentOnce = true;
    const { claim } = await filed(gw); // filing asks Rag for an assessment (call K)
    const ui = renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${claim.id}` });

    await screen.findByRole("heading", { name: "Assessment" });
    expect(await card().findByText("Assessment in progress…")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(3_200);
    expect(await card().findByText("The assessment could not be completed. Run it again.")).toBeInTheDocument();
    expect(card().queryByText("Recommendation only — you decide")).not.toBeInTheDocument();
    await ui.user.click(card().getByRole("button", { name: "Run again" }));
    await vi.advanceTimersByTimeAsync(3_200);
    expect(await card().findByText("Eligible")).toBeInTheDocument();
  });

  it("FE-036: missing documents make it 'Needs review', and an excluded cause is 'Not eligible' with the clause that excludes it", async () => {
    const gw = createFakeGateway();
    gw.flags.assessmentGetsUntilReady = 1; // READY on the first read
    const incomplete = await filed(gw, { labels: ["Photo ID", "Registration certificate (RC)", "Photos of the damage"] });
    const first = renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${incomplete.claim.id}` });

    await screen.findByRole("heading", { name: "Assessment" });
    expect(await card().findByText("Needs review")).toBeInTheDocument();
    expect(card().getByText("Some of the documents the policy requires are missing.")).toBeInTheDocument();
    const rows = within(card().getByRole("table", { name: "Document findings" })).getAllByRole("row").slice(1);
    const repair = within(rows.find((r) => r.textContent?.includes("Repair estimate")) as HTMLElement);
    expect(repair.getByText("Missing")).toBeInTheDocument();
    expect(repair.queryByRole("button")).not.toBeInTheDocument(); // nothing to view
    first.unmount();

    const racing = await filed(gw, { description: "Was racing on the highway when the car hit the divider." });
    renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${racing.claim.id}` });
    await screen.findByRole("heading", { name: "Assessment" });
    expect(await card().findByText("Not eligible")).toBeInTheDocument();
    expect(card().getByText("Auto Insurance - Policy Wording v2 · 4. Exclusions > 4.1 General exclusions")).toBeInTheDocument();
    expect(card().getByText("Recommendation only — you decide")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review" })).toBeInTheDocument(); // still the admin's call
  });

  it("FE-036: the queue and the claim card show the model's recommendation next to the policy's risk at purchase", async () => {
    const gw = createFakeGateway();
    gw.flags.assessmentGetsUntilReady = 1;
    const good = await filed(gw);
    const bad = await filed(gw, { description: "Was racing on the highway when the car hit the divider." });
    const first = renderApp({ gateway: gw, as: "admin", route: "/admin/claims" });

    const rowOf = (n: string) => within(screen.getByRole("link", { name: n }).closest("tr") as HTMLElement);
    expect(await screen.findByRole("columnheader", { name: "Risk at purchase" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Recommendation" })).toBeInTheDocument();
    expect(await rowOf(good.claim.claim_number).findByText("Eligible")).toBeInTheDocument();
    expect(await rowOf(bad.claim.claim_number).findByText("Not eligible")).toBeInTheDocument();
    expect(rowOf(bad.claim.claim_number).getByText("Low · 33/100")).toBeInTheDocument(); // the policy's score is unchanged by the claim
    first.unmount();

    renderApp({ gateway: gw, as: "admin", route: `/admin/claims/${bad.claim.id}` });
    expect(await screen.findByText("Underwriting risk (at purchase)")).toBeInTheDocument();
    expect(screen.getByText("set when the policy was bought, not a rating of this claim")).toBeInTheDocument();
    expect(screen.getByText("Model recommendation")).toBeInTheDocument();
    expect(await screen.findAllByText("Not eligible")).toHaveLength(2); // the claim summary and the assessment card
  });
});
