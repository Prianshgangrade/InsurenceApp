// Drives the three-step "file a claim" wizard (details -> documents -> review) through the real UI.
import { fireEvent, screen } from "@testing-library/react";
import type { ClaimSubmission } from "../../src/api/types.ts";
import { readFileBytes } from "../../src/lib/files.ts";
import type { FakeGateway } from "./fakeGateway.ts";
import { todayIso } from "./data.ts";
import type { renderApp } from "./render.tsx";

type UI = ReturnType<typeof renderApp>;

/** What the fake gateway asks for on an AUTO accident claim (its stand-in for the policy wording). */
export const ACCIDENT_LABELS = [
  "Photo ID",
  "Registration certificate (RC)",
  "Photos of the damage",
  "Repair estimate",
  "Driving licence",
];

const bytes = (...b: number[]) => new Uint8Array(b);
/** Real file signatures (the server detects the type from the bytes). */
export const pdfFile = (name = "document.pdf") =>
  new File([new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n")], name, { type: "application/pdf" });
export const jpegFile = (name = "photo.jpg") => new File([bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46)], name, { type: "image/jpeg" });
export const pngFile = (name = "scan.png") => new File([bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)], name, { type: "image/png" });

/** Sets up (through the gateway's own rules) a submission for an ACCIDENT claim with the given labels uploaded. */
export async function submissionWithDocuments(
  gw: FakeGateway,
  who: "alice" | "bob",
  policyId: string,
  uploads: { label: string; file?: File }[] = ACCIDENT_LABELS.map((label) => ({ label })),
  claimType = "ACCIDENT",
) {
  const api = gw.as(who);
  const sub = await api.post<ClaimSubmission>("/rag/claim-submissions", { policy_id: policyId, claim_type: claimType, incident_date: todayIso(gw) });
  for (const { label, file } of uploads) {
    const f = file ?? pdfFile(`${label.replace(/\W+/g, "-").toLowerCase()}.pdf`);
    const code = sub.requirements.find((r) => r.label === label)?.code as string;
    await api.putRaw(
      `/rag/claim-submissions/${sub.id}/documents/${code}?filename=${encodeURIComponent(f.name)}`,
      new Uint8Array(await readFileBytes(f)),
      f.type,
    );
  }
  return api.get<ClaimSubmission>(`/rag/claim-submissions/${sub.id}`);
}

export interface ClaimFormValues {
  policy?: string;
  type?: string;
  date?: string;
  description?: string;
  amount?: string;
}

export async function fillClaimForm(ui: UI, gw: FakeGateway, values: ClaimFormValues) {
  if (values.policy) {
    await screen.findAllByRole("option", { name: /POL-/ }); // the active policies have loaded
    await ui.user.selectOptions(screen.getByLabelText("Policy"), values.policy);
  }
  if (values.type) await ui.user.selectOptions(screen.getByLabelText("Claim type"), values.type);
  fireEvent.change(screen.getByLabelText("Incident date"), { target: { value: values.date ?? todayIso(gw) } });
  if (values.description) await ui.user.type(screen.getByLabelText("What happened?"), values.description);
  if (values.amount) await ui.user.type(screen.getByLabelText("Amount claimed (₹)"), values.amount);
}

export const continueToDocuments = (ui: UI) => ui.user.click(screen.getByRole("button", { name: "Continue to documents" }));

export async function uploadDocument(ui: UI, label: string, file: File) {
  await ui.user.upload(await screen.findByLabelText(`Upload ${label}`), file);
}

/** Uploads a valid PDF to every slot and waits until each one has been analysed. */
export async function uploadAll(ui: UI, labels: string[] = ACCIDENT_LABELS) {
  for (const label of labels) await uploadDocument(ui, label, pdfFile(`${label.replace(/\W+/g, "-").toLowerCase()}.pdf`));
  await screen.findByText(`${labels.length} of ${labels.length} documents uploaded`);
}

export const continueToReview = (ui: UI) => ui.user.click(screen.getByRole("button", { name: "Continue to review" }));

/** Details -> documents (all uploaded) -> review, stopping on the review step. */
export async function reachReview(ui: UI, gw: FakeGateway, values: ClaimFormValues, labels: string[] = ACCIDENT_LABELS) {
  await fillClaimForm(ui, gw, values);
  await continueToDocuments(ui);
  await uploadAll(ui, labels);
  await continueToReview(ui);
  await screen.findByRole("button", { name: "Submit claim" });
}
