import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { Claim, ClaimDraft, ClaimStatus, ClaimSubmission, CreateClaimSubmissionRequest } from "../../api/types.ts";
import {
  Async,
  Button,
  Card,
  DescriptionList,
  EmptyState,
  ErrorNotice,
  Notice,
  PageHeader,
  Pagination,
  SelectField,
  StatusBadge,
  TextAreaField,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import {
  CLAIM_STATUSES,
  CLAIM_TYPES,
  type ClaimFormValues,
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  isTerminal,
  validateClaimForm,
} from "../../domain/claimRules.ts";
import { displayNumber, formatDate, formatDateTime, formatInr, humanize, parseRupees, todayUtc } from "../../lib/format.ts";
import { validateClaimFile } from "../../lib/files.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";
import { ClaimHelper } from "../../components/AgentHelpers.tsx";
import { ClaimStageNote, ClaimTimeline, ClaimTracker } from "../../components/journey/ClaimVisuals.tsx";
import { DocumentSlot, DocumentsProgress, isComplete, SubmittedDocuments } from "../../components/journey/ClaimDocuments.tsx";
import { StepHeader, StepTitle } from "../../components/journey/QuoteControls.tsx";

// ---- file a claim: details -> documents -> review ---------------------------------------------------------------
type WizardStep = 1 | 2 | 3;

/** A documents submission is tied to what the checklist depends on: policy, claim type and incident date. */
const submissionKey = (v: Pick<CreateClaimSubmissionRequest, "policy_id" | "claim_type" | "incident_date">) =>
  `${v.policy_id}|${v.claim_type}|${v.incident_date}`;

export function ClaimNewPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const [step, setStep] = useState<WizardStep>(1);
  const [values, setValues] = useState<ClaimFormValues>({
    policy_id: params.get("policy") ?? "",
    claim_type: "",
    incident_date: "",
    description: "",
    claimed_amount_inr: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submission, setSubmission] = useState<ClaimSubmission | null>(null);
  const [preparedFor, setPreparedFor] = useState("");
  const [uploading, setUploading] = useState<Record<string, boolean>>({});
  const [slotErrors, setSlotErrors] = useState<Record<string, string>>({});

  // Only ACTIVE policies can have claims filed against them (04 section 2).
  const policies = useQuery({
    queryKey: ["policies", "active"],
    queryFn: () => api.policies.list({ status: "ACTIVE", page_size: 100 }),
  });
  // Step 1 -> 2: Rag derives the required documents from the policy's own wording (04 section 6.9).
  const prepare = useMutation({
    mutationFn: api.rag.createClaimSubmission,
    onSuccess: (next, input) => {
      setSubmission(next);
      setPreparedFor(submissionKey(input));
      setUploading({});
      setSlotErrors({});
      setStep(2);
    },
  });
  const create = useMutation({
    mutationFn: api.claims.create,
    onSuccess: async (claim) => {
      await queryClient.invalidateQueries({ queryKey: ["claims"] });
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
      navigate(`/client/claims/${claim.id}`);
    },
    // A field problem is fixed where the field is, so go back to the details step.
    onError: (err) => {
      if (isApiError(err) && err.code === "VALIDATION_ERROR") setStep(1);
    },
  });

  const set = (patch: Partial<ClaimFormValues>) => setValues((v) => ({ ...v, ...patch }));

  // The claim helper (agent B) proposes values; a field it left empty keeps what the client already typed.
  function applyDraft(d: ClaimDraft) {
    setErrors({});
    set({
      ...(d.policy_id ? { policy_id: d.policy_id } : {}),
      ...(d.claim_type ? { claim_type: d.claim_type } : {}),
      ...(d.incident_date ? { incident_date: d.incident_date } : {}),
      ...(d.claimed_amount_inr !== null ? { claimed_amount_inr: String(d.claimed_amount_inr) } : {}),
      description: d.description,
    });
  }

  function onContinue(e: FormEvent) {
    e.preventDefault();
    prepare.reset();
    create.reset();
    const found = validateClaimForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0 || values.claim_type === "") return;
    const input: CreateClaimSubmissionRequest = {
      policy_id: values.policy_id,
      claim_type: values.claim_type,
      incident_date: values.incident_date,
    };
    // Same policy, type and date: keep the submission (and the files already uploaded). Anything else: a new one.
    if (submission && preparedFor === submissionKey(input)) setStep(2);
    else prepare.mutate(input);
  }

  async function upload(code: string, file: File) {
    if (!submission) return;
    const problem = validateClaimFile(file);
    if (problem) {
      setSlotErrors((s) => ({ ...s, [code]: problem }));
      return;
    }
    setSlotErrors(({ [code]: _gone, ...rest }) => rest);
    setUploading((u) => ({ ...u, [code]: true }));
    try {
      const next = await api.rag.uploadClaimDocument(submission.id, code, file);
      const doc = next.documents.find((d) => d.requirement_code === code);
      // Merge just this document: uploads to other slots may still be in flight and must not be overwritten.
      setSubmission((prev) =>
        prev?.id === next.id && doc
          ? { ...prev, documents: [...prev.documents.filter((d) => d.requirement_code !== code), doc] }
          : prev,
      );
    } catch (e) {
      setSlotErrors((s) => ({ ...s, [code]: isApiError(e) ? e.message : "The upload failed. Try again." }));
    } finally {
      setUploading((u) => ({ ...u, [code]: false }));
    }
  }

  function onSubmit() {
    create.reset();
    const found = validateClaimForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0 || values.claim_type === "") {
      setStep(1);
      return;
    }
    const hasDocuments = submission !== null && (submission.requirements.length > 0 || submission.documents.length > 0);
    create.mutate({
      policy_id: values.policy_id,
      claim_type: values.claim_type,
      incident_date: values.incident_date,
      description: values.description.trim(),
      claimed_amount_inr: parseRupees(values.claimed_amount_inr) as number,
      ...(hasDocuments ? { submission_id: submission.id } : {}),
    });
  }

  const serverFields: Record<string, string> = {};
  if (isApiError(create.error) && create.error.code === "VALIDATION_ERROR") {
    for (const d of create.error.details) serverFields[d.field.split(/[./]/).pop() ?? d.field] = d.issue;
  }
  const fieldError = (name: string) => errors[name] ?? serverFields[name];
  const noActive = policies.data && policies.data.items.length === 0;

  const requirements = submission?.requirements ?? [];
  const documents = submission?.documents ?? [];
  const complete = submission !== null && isComplete(requirements, documents);
  const anyUploading = Object.values(uploading).some(Boolean);
  const hasChecklist = submission?.checklist_status === "READY" && requirements.length > 0;
  const policyNumber = policies.data?.items.find((p) => p.id === values.policy_id)?.policy_number;

  const steps = [
    { label: "Details", done: step > 1 },
    { label: "Documents", done: step > 2 },
    { label: "Review", done: false },
  ];

  return (
    <>
      <PageHeader
        eyebrow="File a claim"
        title="File a claim"
        subtitle="Tell us what happened, add the documents your policy asks for, and a claims officer takes it from there."
      />
      <div className="max-w-3xl">
        <StepHeader steps={steps} label="Claim steps" />

        {step === 1 && !noActive && (
          <div className="mb-4">
            <ClaimHelper policyId={values.policy_id} onApply={applyDraft} />
          </div>
        )}
        {step === 1 && (
          <form onSubmit={onContinue} noValidate className="space-y-4">
            {noActive && (
              <Notice tone="warning">
                You have no active policies. Claims can only be filed against an active policy.{" "}
                <Link to="/client/policies" className="font-medium underline">
                  View policies
                </Link>
              </Notice>
            )}
            <Card title={<StepTitle n={1} done={false}>Claim details</StepTitle>}>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <SelectField
                    label="Policy"
                    value={values.policy_id}
                    onChange={(e) => set({ policy_id: e.target.value })}
                    error={fieldError("policy_id")}
                    disabled={policies.isPending}
                  >
                    <option value="">{policies.isPending ? "Loading policies…" : "Select an active policy"}</option>
                    {policies.data?.items.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.policy_number} — {humanize(p.product_type)} · {formatInr(p.coverage_amount_inr)} cover
                      </option>
                    ))}
                  </SelectField>
                  {policies.isError && <ErrorNotice error={policies.error} />}
                </div>
                <SelectField
                  label="Claim type"
                  value={values.claim_type}
                  onChange={(e) => set({ claim_type: e.target.value as ClaimFormValues["claim_type"] })}
                  error={fieldError("claim_type")}
                >
                  <option value="">Select a type</option>
                  {CLAIM_TYPES.map((c) => (
                    <option key={c} value={c}>
                      {humanize(c)}
                    </option>
                  ))}
                </SelectField>
                <TextField
                  label="Incident date"
                  type="date"
                  max={todayUtc()}
                  value={values.incident_date}
                  onChange={(e) => set({ incident_date: e.target.value })}
                  error={fieldError("incident_date")}
                />
                <div className="sm:col-span-2">
                  <TextAreaField
                    label="What happened?"
                    value={values.description}
                    onChange={(e) => set({ description: e.target.value })}
                    error={fieldError("description")}
                    hint={`${DESCRIPTION_MIN} to ${DESCRIPTION_MAX} characters`}
                  />
                </div>
                <TextField
                  label="Amount claimed (₹)"
                  inputMode="numeric"
                  value={values.claimed_amount_inr}
                  onChange={(e) => set({ claimed_amount_inr: e.target.value })}
                  error={fieldError("claimed_amount_inr")}
                  hint="Whole rupees"
                />
              </div>
            </Card>
            <ErrorNotice error={prepare.error} title="We couldn't prepare your documents checklist" />
            <div className="flex gap-3">
              <Button type="submit" loading={prepare.isPending}>
                Continue to documents
              </Button>
              <Link to="/client/claims">
                <Button variant="secondary">Cancel</Button>
              </Link>
            </div>
          </form>
        )}

        {step === 2 && submission && (
          <div className="space-y-4">
            <Card title={<StepTitle n={2} done={complete}>Your documents</StepTitle>}>
              {hasChecklist ? (
                <>
                  {submission.wording && (
                    <p className="mb-3 text-sm text-slate-600">
                      Your policy's terms ({submission.wording.title}, version {submission.wording.version}) ask for these documents.
                      Our system checks each one as you upload it.
                    </p>
                  )}
                  <DocumentsProgress done={requirements.filter((r) => documents.some((d) => d.requirement_code === r.code)).length} total={requirements.length} />
                  <ul aria-label="Required documents" className="grid gap-3 sm:grid-cols-2">
                    {requirements.map((r) => (
                      <DocumentSlot
                        key={r.code}
                        requirement={r}
                        document={documents.find((d) => d.requirement_code === r.code)}
                        uploading={uploading[r.code] === true}
                        error={slotErrors[r.code]}
                        onFile={(file) => void upload(r.code, file)}
                      />
                    ))}
                  </ul>
                </>
              ) : (
                <Notice tone="info">The terms of your policy don't list required documents. You can file your claim and an officer will review it.</Notice>
              )}
            </Card>
            <div className="flex gap-3">
              <Button variant="secondary" onClick={() => setStep(1)}>
                Back
              </Button>
              <Button disabled={!complete || anyUploading} onClick={() => setStep(3)}>
                Continue to review
              </Button>
            </div>
          </div>
        )}

        {step === 3 && submission && (
          <div className="space-y-4">
            <Card title={<StepTitle n={3} done={false}>Review your claim</StepTitle>}>
              <DescriptionList
                items={[
                  { label: "Policy", value: policyNumber ?? "—" },
                  { label: "Claim type", value: values.claim_type ? humanize(values.claim_type) : "—" },
                  { label: "Incident date", value: formatDate(values.incident_date) },
                  { label: "Amount claimed", value: formatInr(parseRupees(values.claimed_amount_inr)) },
                ]}
              />
              <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-500">What happened</p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{values.description.trim()}</p>
            </Card>
            <Card title="Documents">
              {documents.length > 0 ? (
                <SubmittedDocuments submission={submission} label="Documents to submit" />
              ) : (
                <p className="text-sm text-slate-600">No documents were requested for this claim.</p>
              )}
            </Card>
            <Notice tone="info">A claims officer makes the final decision on every claim. You'll be notified at each step.</Notice>
            {create.error && !(isApiError(create.error) && create.error.code === "VALIDATION_ERROR") && (
              <ErrorNotice error={create.error} title="We couldn't file your claim" />
            )}
            <div className="flex gap-3">
              <Button
                variant="secondary"
                onClick={() => {
                  create.reset();
                  setStep(2);
                }}
              >
                Back
              </Button>
              <Button loading={create.isPending} onClick={onSubmit}>
                Submit claim
              </Button>
            </div>
          </div>
        )}

        {step === 1 && isApiError(create.error) && create.error.code === "VALIDATION_ERROR" && (
          <div className="mt-4">
            <ErrorNotice error={create.error} title="We couldn't file your claim" />
          </div>
        )}
      </div>
    </>
  );
}

// ---- list -------------------------------------------------------------------------------------------------
export function ClaimListPage() {
  const [status, setStatus] = useState<ClaimStatus | "">("");
  const [page, setPage] = usePageState(status);
  const claims = useQuery({
    queryKey: ["claims", "list", { status, page }],
    queryFn: () => api.claims.list({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <>
      <PageHeader
        title="My claims"
        subtitle="Track every claim from filing to payout."
        actions={
          <Link to="/client/claims/new">
            <Button>File a claim</Button>
          </Link>
        }
      />
      <div className="mb-4 max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as ClaimStatus | "")}>
          <option value="">All statuses</option>
          {CLAIM_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={claims}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No claims found">
              <Link to="/client/claims/new" className="text-teal-700 hover:underline">
                File a claim
              </Link>{" "}
              if something has happened to your insured property or health.
            </EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Claim", "Policy", "Type", "Incident", "Claimed", "Approved", "Status"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((c) => (
                      <tr key={c.id} className={t.row}>
                        <td className={t.td}>
                          <Link to={`/client/claims/${c.id}`} className="font-medium text-teal-700 hover:underline">
                            {c.claim_number}
                          </Link>
                        </td>
                        <td className={t.td}>{displayNumber("POL", c.policy_id)}</td>
                        <td className={t.td}>{humanize(c.claim_type)}</td>
                        <td className={t.td}>{formatDate(c.incident_date)}</td>
                        <td className={t.td}>{formatInr(c.claimed_amount_inr)}</td>
                        <td className={t.td}>{c.approved_amount_inr === null ? "—" : formatInr(c.approved_amount_inr)}</td>
                        <td className={t.td}>
                          <StatusBadge value={c.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </>
  );
}

// ---- tracker + timeline (shared with the admin detail page) ----------------------------------------------------
// Implementation lives in components/journey/ClaimVisuals.tsx; re-exported so the admin page keeps its import path.
export { ClaimTimeline, ClaimTracker };

function PayoutCard({ claim }: { claim: Claim }) {
  const payout = useQuery({
    queryKey: ["payout", claim.payout_id],
    queryFn: () => api.billing.payout(claim.payout_id as string),
    enabled: Boolean(claim.payout_id),
    refetchInterval: claim.status === "PAID" ? false : 5000,
  });
  if (!claim.payout_id) return null;
  return (
    <Card title="Payout">
      <Async query={payout}>
        {(p) => (
          <DescriptionList
            items={[
              { label: "Payout", value: p.payout_number },
              { label: "Amount", value: formatInr(p.amount_inr) },
              { label: "Status", value: <StatusBadge value={p.status} /> },
              { label: "Paid on", value: formatDateTime(p.paid_at) },
            ]}
          />
        )}
      </Async>
    </Card>
  );
}

/** The documents filed with the claim and what the automatic check said about each (read-only; no verdict). */
function ClaimDocumentsCard({ claim }: { claim: Claim }) {
  const submission = useQuery({
    queryKey: ["claim-submission", claim.submission_id],
    queryFn: () => api.rag.claimSubmission(claim.submission_id as string),
    enabled: Boolean(claim.submission_id),
  });
  if (!claim.submission_id) return null;
  return (
    <Card title="Documents">
      <Async query={submission}>{(s) => <SubmittedDocuments submission={s} label="Submitted documents" />}</Async>
    </Card>
  );
}

export function ClaimDetailPage() {
  const { id = "" } = useParams();
  // Live tracker: poll until the claim reaches a terminal state.
  const claim = useQuery({
    queryKey: ["claim", id],
    queryFn: () => api.claims.get(id),
    refetchInterval: (q) => (q.state.data && isTerminal(q.state.data.status) ? false : 5000),
  });
  return (
    <Async query={claim}>
      {(c) => (
        <>
          <PageHeader
            title={c.claim_number}
            subtitle={`${humanize(c.claim_type)} claim on ${displayNumber("POL", c.policy_id)} · filed ${formatDateTime(c.created_at)}`}
            actions={<StatusBadge value={c.status} />}
          />
          <Card className="mb-6">
            <ClaimTracker claim={c} />
            <ClaimStageNote status={c.status} />
            {!isTerminal(c.status) && (
              <p className="mt-3 flex items-center gap-2 text-xs text-slate-500">
                <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                Live — this page updates automatically.
              </p>
            )}
          </Card>
          <div className="grid gap-6 lg:grid-cols-3">
            <div className="space-y-6 lg:col-span-2">
              <Card title="Claim details">
                <DescriptionList
                  items={[
                    { label: "Incident date", value: formatDate(c.incident_date) },
                    { label: "Amount claimed", value: formatInr(c.claimed_amount_inr) },
                    { label: "Amount approved", value: c.approved_amount_inr === null ? "—" : formatInr(c.approved_amount_inr) },
                    { label: "Policy cover", value: `${formatInr(c.policy_snapshot.coverage_amount_inr)} (deductible ${formatInr(c.policy_snapshot.deductible_inr)})` },
                  ]}
                />
                <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-500">Description</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{c.description}</p>
                {c.status === "REJECTED" && c.rejection_reason && (
                  <div className="mt-4">
                    <Notice tone="warning">
                      <strong>Rejection reason:</strong> {c.rejection_reason}
                    </Notice>
                  </div>
                )}
              </Card>
              <ClaimDocumentsCard claim={c} />
              <PayoutCard claim={c} />
            </div>
            <Card title="History">
              <ClaimTimeline claim={c} />
            </Card>
          </div>
        </>
      )}
    </Async>
  );
}
